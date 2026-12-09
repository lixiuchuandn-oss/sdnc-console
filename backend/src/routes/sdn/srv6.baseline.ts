import { IsNull } from 'typeorm';
import { AppDataSource } from '../../config/database';
import { VRConfig } from '../../entities/vRouter/VRConfig';
import type { Srv6EndpointSlot } from '../../entities/vRouter/srv6Tunnel.types';
import { freezeSrv6BaselineJson, stripForeignDomains } from '../../utils/vrConfigDomains';
import { vrConfigWriteLockKey, withSqliteWriteLock } from '../../utils/sqliteWriteLock';
import { listAliveContributionsForVr } from './srv6.recompute';

const vrRepo = () => AppDataSource.getRepository(VRConfig);

const slotLabel = (slot: Srv6EndpointSlot) =>
  ({ peA: 'PE-A', peB: 'PE-B', ceA: 'CE-A', ceB: 'CE-B' } as const)[slot];

export type Srv6TunnelEndpointRef = {
  slot: Srv6EndpointSlot;
  vrId: string;
};

/**
 * 隧道创建时捕获四端 VR 当前 config_json 为基线（仅首次写入）。
 * 须在平台库被隧道注入覆盖之前调用。
 */
export const captureSrv6BaselinesForTunnel = async (
  tunnelId: string,
  endpoints: Srv6TunnelEndpointRef[],
): Promise<void> => {
  const now = new Date();
  for (const { slot, vrId } of endpoints) {
    await withSqliteWriteLock(vrConfigWriteLockKey(vrId), async () => {
      const record = await vrRepo().findOne({ where: { uuid: vrId } });
      if (!record?.config_json) {
        const err = new Error(`${slotLabel(slot)}：对应 VR 配置不存在，无法捕获 SRv6 基线`);
        (err as Error & { statusCode: number }).statusCode = 409;
        throw err;
      }
      if (record.srv6BaselineJson) return;

      // 条件更新：仅当基线仍为空时写入，降低 TOCTOU 竞态
      const result = await vrRepo().update(
        { uuid: vrId, srv6BaselineJson: IsNull() },
        {
          srv6BaselineJson: freezeSrv6BaselineJson(record.config_json),
          srv6BaselineAt: now,
          srv6BaselineTunnelId: tunnelId,
        },
      );
      if (!result.affected) {
        // 并行隧道可能已抢先写入基线，复检后跳过即可
        const again = await vrRepo().findOne({ where: { uuid: vrId } });
        if (!again?.srv6BaselineJson) {
          const err = new Error(`${slotLabel(slot)}：捕获 SRv6 基线失败`);
          (err as Error & { statusCode: number }).statusCode = 409;
          throw err;
        }
      }
    });
  }
};

export const parseSrv6Baseline = (record: VRConfig): Record<string, unknown> | null => {
  const raw = record.srv6BaselineJson;
  if (!raw || typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return stripForeignDomains(parsed, 'srv6') as Record<string, unknown>;
  } catch {
    return null;
  }
};

/**
 * P4：零隧道时将基线对齐为当前 config_json（向导态为权威）。
 * @returns 是否执行了重置
 */
export const resetSrv6BaselineWhenNoTunnels = async (vrUuid: string): Promise<boolean> => {
  const id = String(vrUuid || '').trim();
  if (!id) return false;

  return withSqliteWriteLock(vrConfigWriteLockKey(id), async () => {
    const alive = await listAliveContributionsForVr(id);
    if (alive.length > 0) return false;

    const record = await vrRepo().findOne({ where: { uuid: id } });
    if (!record?.config_json) return false;

    record.srv6BaselineJson = freezeSrv6BaselineJson(record.config_json);
    record.srv6BaselineAt = new Date();
    record.srv6BaselineTunnelId = null;
    await vrRepo().save(record);
    return true;
  });
};

/** P4：强制将基线重置为当前 config_json（须无存活隧道引用） */
export const forceResetSrv6BaselineFromConfig = async (vrUuid: string): Promise<void> => {
  const id = String(vrUuid || '').trim();
  const alive = await listAliveContributionsForVr(id);
  if (alive.length > 0) {
    const names = [...new Set(alive.map((c) => c.tunnelName))].join('、');
    const err = new Error(
      `该 VR 仍被 ${alive.length} 条存活隧道引用（${names}），无法重置基线。请先删除相关隧道。`,
    );
    (err as Error & { statusCode: number }).statusCode = 409;
    throw err;
  }
  const ok = await resetSrv6BaselineWhenNoTunnels(id);
  if (!ok) {
    const err = new Error('VR 配置不存在或无法重置基线');
    (err as Error & { statusCode: number }).statusCode = 404;
    throw err;
  }
};
