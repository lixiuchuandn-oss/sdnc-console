import { AppDataSource } from '../../config/database';
import { VRConfig } from '../../entities/vRouter/VRConfig';
import { getVR2QueryResult } from './vrController';
import { extractRoleFromVr2Config } from './ibrVrRoleResolve';

export type Vr2PlatformSyncResult = {
  ok: boolean;
  updated: number;
  /** 有 vr_config 行：跳过 config_json / 快照 / 基线，最多同步 role */
  skippedLedger: number;
  noConfig: number;
  errors: number;
  queried: number;
  error?: string;
};

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * 从 CSMCTL VR2 同步平台角色展示。
 * 永不写 config_json / rolePreSnapshot / srv6BaselineJson；无行时不 create。
 * 对端无 VR2 时保留既有 vr_config，不删除。
 */
export async function syncVr2ConfigsToPlatform(
  uuids: string[],
  options?: { concurrency?: number; maxAttempts?: number; onlyMissingRole?: boolean },
): Promise<Vr2PlatformSyncResult> {
  const unique = [...new Set(uuids.map((u) => String(u || '').trim()).filter(Boolean))];
  const result: Vr2PlatformSyncResult = {
    ok: false,
    updated: 0,
    skippedLedger: 0,
    noConfig: 0,
    errors: 0,
    queried: unique.length,
  };
  if (unique.length === 0) {
    result.ok = true;
    return result;
  }

  const configRepo = AppDataSource.getRepository(VRConfig);
  let targetUuids = unique;
  if (options?.onlyMissingRole) {
    const existingRows = await configRepo.find({ select: ['uuid', 'role'] });
    const roleByUuid = new Map<string, string>();
    for (const row of existingRows) {
      const id = String(row.uuid || '').trim();
      const role = String(row.role || '').trim();
      if (id && role) roleByUuid.set(id, role);
    }
    targetUuids = unique.filter((u) => !roleByUuid.has(u));
    result.queried = targetUuids.length;
    if (targetUuids.length === 0) {
      result.ok = true;
      return result;
    }
  }

  const concurrency = options?.concurrency ?? 10;
  const maxAttempts = options?.maxAttempts ?? 1;

  await mapWithConcurrency(targetUuids, concurrency, async (uuid) => {
    const r = await getVR2QueryResult(uuid, { maxAttempts });
    if (r.transportError) {
      result.errors += 1;
      return;
    }
    if (r.csmBizError || !r.config) {
      result.noConfig += 1;
      return;
    }

    const role = extractRoleFromVr2Config(r.config);
    const row = await configRepo.findOne({ where: { uuid } });
    if (!row) {
      result.skippedLedger += 1;
      return;
    }

    result.skippedLedger += 1;
    if (role && row.role !== role) {
      row.role = role;
      await configRepo.save(row);
    }
  });

  result.ok = result.errors < targetUuids.length;
  if (!result.ok && result.updated === 0) {
    result.error = `VR2 同步全部失败（${result.errors}/${targetUuids.length}）`;
  }
  return result;
}
