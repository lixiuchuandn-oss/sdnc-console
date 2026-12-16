import { Router, Request, Response } from 'express';
import { In } from 'typeorm';
import { AppDataSource } from '../../config/database';
import { logger } from '../../utils/logger';
import { IbrHaGroup } from '../../entities/vRouter/IbrHaGroup';
import { SRv6Tunnel, SRv6Status } from '../../entities/vRouter/SRv6Tunnel';
import { VRCacheBasic } from '../../entities/vRouter/VRCacheBasic';
import { VRConfig } from '../../entities/vRouter/VRConfig';
import type { Srv6TunnelTrafficSnapshot } from '../../entities/vRouter/srv6Tunnel.types';
import {
  pushVRConfig,
  sanitizeConfig,
  stripMeta,
  mapDeployErrorToResponse,
} from '../../services/vrouter/vrConfigDeploy';
import {
  buildEndpointFingerprintFromRows,
  mergeArchiveIntoTunnel,
  parseSrv6ArchiveFromBody,
  validateTunnelArchiveRequired,
} from './srv6.archive';
import { auditSrv6Tunnel, auditSrv6Vr } from './srv6.audit';
import { forceResetSrv6BaselineFromConfig } from './srv6.baseline';
import { deleteSrv6TunnelWithRevert } from './srv6.delete';
import { queryFlagOff } from './deleteRevertFlags';
import {
  assertNoSrv6ContributionConflictsForTunnel,
  findAliveTunnelsByVr,
  getHubPeUuid,
  isHubTunnel,
} from './srv6.hub';
import { resolveHubBindingsWithInventory } from './srv6.hubInventory';
import { buildSrv6TunnelHealth, evaluateSrv6HealthVerdict } from './srv6.health';
import { buildSrv6TunnelHealthSummaries } from './srv6.listHealth';
import { reconcileAllSrv6Vrs } from './srv6.reconcile';
import { buildSrv6Topology } from './srv6.topology';
import {
  buildSrv6TopologyRuntime,
  buildTrafficSnapshot,
  persistSrv6TrafficSnapshots,
  sampleSrv6TunnelTrafficSnapshot,
} from './srv6.runtime';
import {
  buildCeHaRuntimeIndex,
  buildSrv6TunnelRuntimeProjection,
  readVrHealthStatus,
  shouldClearSrv6HealthOnUpdate,
  type Srv6HealthClearComparable,
} from './srv6.runtimeView';
import { findSrv6TunnelsReferencingVr } from './srv6.references';
import { alignReuseVrfTunnelArchive } from './srv6.reuseRdRt';
import { syncSrv6TunnelPlatformConfigs } from './srv6.sync';
import {
  hasSrv6EndpointConflict,
  hasSrv6NameConflict,
  normalizeSrv6TunnelPayload,
  validateSrv6VrEndpointsForCreate,
} from './srv6.validation';
import { assertSrv6TunnelHaCePair } from './srv6.haBinding';
import {
  buildCeHaAnnotationIndex,
  presentSrv6TunnelsWithLiveHa,
} from '../../services/vrouter/haGroupTunnelMetadata';

export const srv6Routes = Router();
const srv6Log = logger.child('SRv6');
const repo = () => AppDataSource.getRepository(SRv6Tunnel);
const vrConfigRepo = () => AppDataSource.getRepository(VRConfig);
const vrCacheBasicRepo = () => AppDataSource.getRepository(VRCacheBasic);

function cloneComparableValue<T>(value: T): T {
  if (value == null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function captureComparableFields(t: Srv6HealthClearComparable): Srv6HealthClearComparable {
  return {
    peA: t.peA,
    peB: t.peB,
    ceA: t.ceA,
    ceB: t.ceB,
    tunnelTopology: t.tunnelTopology,
    hubPeSlot: t.hubPeSlot,
    hubVrfMode: t.hubVrfMode,
    injectedDelta: cloneComparableValue(t.injectedDelta),
    endpointFingerprint: cloneComparableValue(t.endpointFingerprint),
    hubBindings: cloneComparableValue(t.hubBindings),
  };
}

async function loadSrv6RuntimeContext(
  tunnels: Array<Pick<SRv6Tunnel, 'peA' | 'peB' | 'ceA' | 'ceB'>>,
) {
  const groups = await AppDataSource.getRepository(IbrHaGroup).find({ relations: ['members'] });
  const haIndex = buildCeHaAnnotationIndex(groups);
  const uuids = new Set<string>();
  for (const t of tunnels) {
    for (const slot of ['peA', 'peB', 'ceA', 'ceB'] as const) {
      const id = String(t[slot] || '').trim();
      if (id) uuids.add(id);
    }
  }
  for (const g of groups) {
    for (const m of g.members || []) {
      const id = String(m.vrUuid || '').trim();
      if (id) uuids.add(id);
    }
  }
  const cacheRows = uuids.size
    ? await vrCacheBasicRepo().find({
        where: { uuid: In([...uuids]) },
        select: ['uuid', 'data'],
      })
    : [];
  const healthStatusByVr = new Map<string, string | null>();
  for (const row of cacheRows) {
    healthStatusByVr.set(row.uuid, readVrHealthStatus(row.data));
  }
  const haRuntimeIndex = buildCeHaRuntimeIndex(groups, healthStatusByVr);
  return { haIndex, healthStatusByVr, haRuntimeIndex };
}

const applyArchiveToTunnelEntity = (
  entity: SRv6Tunnel,
  body: unknown,
  vrRows: { uuid: string; role?: string | null; config_json?: string | null }[],
  endpoints: { peA: string; peB: string; ceA: string; ceB: string },
) => {
  const parsed = parseSrv6ArchiveFromBody(body);
  if (!parsed.ok) return parsed;

  let fingerprint = parsed.archive.endpointFingerprint;
  if (!fingerprint) {
    fingerprint = buildEndpointFingerprintFromRows(endpoints, vrRows, {
      peAInnerIf: parsed.archive.peAInnerIf || undefined,
      peBInnerIf: parsed.archive.peBInnerIf || undefined,
    }, {
      hubPeSlot: parsed.archive.hubPeSlot,
      hubBindings: parsed.archive.hubBindings,
    });
  }
  mergeArchiveIntoTunnel(entity, {
    ...parsed.archive,
    endpointFingerprint: fingerprint ?? parsed.archive.endpointFingerprint,
    tunnelTopology: parsed.archive.tunnelTopology ?? 'S',
  });
  return { ok: true as const };
};

// 列表：获取所有 SRv6 隧道
srv6Routes.get('/', async (req, res, next) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (
        !(
          role === 'super_admin' ||
          perms.includes('networks.srv6:read') ||
          perms.includes('networks.srv6:write')
        )
      ) {
        return res.status(403).json({ message: '权限不足：需要读取权限 networks.srv6:read' });
      }
    }
    const list = await repo().find({ order: { createdAt: 'DESC' } });
    const { haIndex, healthStatusByVr, haRuntimeIndex } = await loadSrv6RuntimeContext(list);
    const rawById = new Map(list.map((t) => [t.id, t]));
    const presented = presentSrv6TunnelsWithLiveHa(list, haIndex).map((t) => ({
      ...t,
      ...buildSrv6TunnelRuntimeProjection(
        rawById.get(t.id) || t,
        healthStatusByVr,
        haRuntimeIndex,
      ),
    }));
    const includeHealth =
      String(req.query.includeHealth || '') === '1' ||
      String(req.query.includeHealth || '').toLowerCase() === 'true';
    if (!includeHealth) {
      res.json(presented);
      return;
    }
    const summaries = await buildSrv6TunnelHealthSummaries(list);
    // 配置健康只读对账，不得在 GET 上把 lifecycle status 写回 available（见 ibr-ha-vrrp-health-and-rollback §7）
    res.json(
      presented.map((t) => {
        const h = summaries[t.id];
        return {
          ...t,
          configHealth: h?.configHealth ?? null,
          configHealthMessage: h?.message ?? null,
          configHealthIssueCount: h?.issueCount ?? 0,
          configHealthCheckedAt: h?.checkedAt ?? null,
        };
      }),
    );
  } catch (e) {
    next(e);
  }
});

// 创建：新增 SRv6 隧道（初始状态为 creating）
srv6Routes.post('/', async (req, res, next) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (!(role === 'super_admin' || perms.includes('networks.srv6:write'))) {
        return res.status(403).json({ message: '权限不足：需要写入权限 networks.srv6:write' });
      }
    }
    const normalized = normalizeSrv6TunnelPayload(req.body);
    if (!normalized.ok) {
      res.status(400).json({ message: normalized.message });
      return;
    }

    const existing = await repo().find();
    if (hasSrv6NameConflict(existing, normalized.value.name)) {
      res.status(409).json({ message: `已存在同名 SRv6 隧道：${normalized.value.name}` });
      return;
    }
    if (hasSrv6EndpointConflict(existing, normalized.value)) {
      res.status(409).json({ message: '已存在相同 PE/CE 端点组合的 SRv6 隧道' });
      return;
    }

    const endpointIds = [
      normalized.value.peA,
      normalized.value.peB,
      normalized.value.ceA,
      normalized.value.ceB,
    ];
    const vrRows = await vrConfigRepo().find({ where: { uuid: In(endpointIds) } });
    const vrCheck = validateSrv6VrEndpointsForCreate(normalized.value, vrRows);
    if (!vrCheck.ok) {
      res.status(400).json({ message: vrCheck.message });
      return;
    }

    const item = repo().create({
      ...normalized.value,
      status: SRv6Status.CREATING,
    });
    const archiveApplied = applyArchiveToTunnelEntity(item, req.body, vrRows, normalized.value);
    if (!archiveApplied.ok) {
      res.status(400).json({ message: archiveApplied.message });
      return;
    }
    const archiveCheck = validateTunnelArchiveRequired(item);
    if (!archiveCheck.ok) {
      res.status(400).json({ message: archiveCheck.message });
      return;
    }

    const haCheck = await assertSrv6TunnelHaCePair(item);
    if (!haCheck.ok) {
      res.status(400).json({ message: haCheck.message });
      return;
    }

    await alignReuseVrfTunnelArchive(item);

    const saved = await repo().save(item);

    if (isHubTunnel(saved)) {
      const hubUuid = getHubPeUuid(saved);
      if (hubUuid && saved.hubBindings) {
        saved.hubBindings = await resolveHubBindingsWithInventory(
          hubUuid,
          saved.id,
          saved.hubBindings,
          saved.hubVrfMode,
        );
        await repo().save(saved);
      }
    }

    try {
      await assertNoSrv6ContributionConflictsForTunnel(saved, { excludeTunnelId: saved.id });
      await syncSrv6TunnelPlatformConfigs(saved);
    } catch (syncErr: unknown) {
      await repo().delete({ id: saved.id });
      const err = syncErr as Error & { statusCode?: number; conflicts?: unknown };
      if (err?.statusCode === 409) {
        await auditSrv6Tunnel(
          req,
          'SRv6 Create Tunnel',
          `创建失败（贡献冲突）：${saved.name}`,
          false,
          saved.id,
        );
        res.status(409).json({ message: err.message, conflicts: err.conflicts });
        return;
      }
      throw syncErr;
    }

    await auditSrv6Tunnel(
      req,
      'SRv6 Create Tunnel',
      `创建隧道：${saved.name}（四端已 sync）`,
      true,
      saved.id,
    );

    // 模拟异步完成：短暂延迟后置为 available
    setTimeout(async () => {
      try {
        await repo().update({ id: saved.id }, { status: SRv6Status.AVAILABLE });
      } catch (e) {
        // ignore
      }
    }, 1000);
    res.status(201).json(saved);
  } catch (e) {
    next(e);
  }
});

// 更新：编辑 SRv6 隧道基础关系（不在此阶段做 PE/CE 配置完整性校验）
srv6Routes.put('/:id', async (req, res, next) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (!(role === 'super_admin' || perms.includes('networks.srv6:write'))) {
        return res.status(403).json({ message: '权限不足：需要写入权限 networks.srv6:write' });
      }
    }
    const id = String(req.params.id);
    const current = await repo().findOne({ where: { id } });
    if (!current) {
      res.status(404).json({ message: '未找到隧道' });
      return;
    }

    const normalized = normalizeSrv6TunnelPayload(req.body);
    if (!normalized.ok) {
      res.status(400).json({ message: normalized.message });
      return;
    }

    const existing = await repo().find();
    if (hasSrv6NameConflict(existing, normalized.value.name, id)) {
      res.status(409).json({ message: `已存在同名 SRv6 隧道：${normalized.value.name}` });
      return;
    }
    if (hasSrv6EndpointConflict(existing, normalized.value, id)) {
      res.status(409).json({ message: '已存在相同 PE/CE 端点组合的 SRv6 隧道' });
      return;
    }

    const prevComparable = captureComparableFields(current);
    repo().merge(current, normalized.value);
    const vrRows = await vrConfigRepo().find({
      where: {
        uuid: In([
          normalized.value.peA,
          normalized.value.peB,
          normalized.value.ceA,
          normalized.value.ceB,
        ]),
      },
    });
    const archiveApplied = applyArchiveToTunnelEntity(
      current,
      req.body,
      vrRows,
      normalized.value,
    );
    if (!archiveApplied.ok) {
      res.status(400).json({ message: archiveApplied.message });
      return;
    }

    const archiveCheck = validateTunnelArchiveRequired(current);
    if (!archiveCheck.ok) {
      res.status(400).json({ message: archiveCheck.message });
      return;
    }

    const haCheck = await assertSrv6TunnelHaCePair(current);
    if (!haCheck.ok) {
      res.status(400).json({ message: haCheck.message });
      return;
    }

    await alignReuseVrfTunnelArchive(current, { excludeTunnelId: current.id });

    try {
      await assertNoSrv6ContributionConflictsForTunnel(current, { excludeTunnelId: current.id });
    } catch (conflictErr: unknown) {
      const err = conflictErr as Error & { statusCode?: number; conflicts?: unknown };
      if (err?.statusCode === 409) {
        await auditSrv6Tunnel(
          req,
          'SRv6 Update Tunnel',
          `更新失败（贡献冲突）：${current.name}`,
          false,
          current.id,
        );
        res.status(409).json({ message: err.message, conflicts: err.conflicts });
        return;
      }
      throw conflictErr;
    }

    if (isHubTunnel(current)) {
      const hubUuid = getHubPeUuid(current);
      if (hubUuid && current.hubBindings) {
        current.hubBindings = await resolveHubBindingsWithInventory(
          hubUuid,
          current.id,
          current.hubBindings,
          current.hubVrfMode,
        );
      }
    }

    if (shouldClearSrv6HealthOnUpdate(prevComparable, current)) {
      current.lastHealthReportJson = null;
      current.lastHealthStatus = null;
      current.lastHealthCheckedAt = null;
      current.lastTrafficSnapshotJson = null;
    }

    const saved = await repo().save(current);
    await syncSrv6TunnelPlatformConfigs(saved);
    await auditSrv6Tunnel(
      req,
      'SRv6 Update Tunnel',
      `更新隧道：${saved.name}（四端已 sync）`,
      true,
      saved.id,
    );
    res.json(saved);
  } catch (e) {
    next(e);
  }
});

/** P4：SRv6 配置对账（只读） */
srv6Routes.get('/reconcile', async (req, res, next) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (
        !(
          role === 'super_admin' ||
          perms.includes('networks.srv6:read') ||
          perms.includes('networks.srv6:write')
        )
      ) {
        return res.status(403).json({ message: '权限不足：需要读取权限 networks.srv6:read' });
      }
    }
    const vrUuid = typeof req.query.vrUuid === 'string' ? req.query.vrUuid.trim() : undefined;
    const report = await reconcileAllSrv6Vrs({ repair: false, vrUuid });
    res.json(report);
  } catch (e) {
    next(e);
  }
});

/** P2：架构拓扑聚合（入口隧道 → Hub(含双 Hub 一跳扩展) + 隧道 + 拓扑内对账） */
srv6Routes.get('/topology/:tunnelId', async (req, res, next) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (
        !(
          role === 'super_admin' ||
          perms.includes('networks.srv6:read') ||
          perms.includes('networks.srv6:write')
        )
      ) {
        return res.status(403).json({ message: '权限不足：需要读取权限 networks.srv6:read' });
      }
    }
    const tunnelId = String(req.params.tunnelId || '').trim();
    if (!tunnelId) {
      res.status(400).json({ message: '缺少 tunnelId' });
      return;
    }
    const topo = await buildSrv6Topology(tunnelId, { reconcile: req.query.reconcile !== '0' });
    if (!topo) {
      res.status(404).json({ message: '隧道不存在' });
      return;
    }
    res.json(topo);
  } catch (e) {
    next(e);
  }
});

/** P4：SRv6 配置对账并可选修复 */
/** R2：SRv6 隧道运行态（实时拉设备 localsid 计数 + 公网 BGP），docs/ibr-srv6-runtime-topology.md §5.2 */
srv6Routes.get('/topology-runtime', async (req, res, next) => {
  try {
    const role = (req as any).user?.role;
    const perms: string[] = Array.isArray((req as any).user?.permissions) ? (req as any).user?.permissions : [];
    if (!(role === 'super_admin' || perms.includes('networks.srv6:read') || perms.includes('networks.srv6:write'))) {
      return res.status(403).json({ message: '权限不足：需要读取权限 networks.srv6:read' });
    }
    const ids = String(req.query.tunnelIds || '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 64);
    if (!ids.length) {
      res.status(400).json({ message: '缺少 tunnelIds' });
      return;
    }
    const sample = String(req.query.sample || '') === '2' ? 2 : 1;
    const runtime = await buildSrv6TopologyRuntime(ids, { sample });
    const snapshotEntries: Array<{ tunnelId: string; snapshot: Srv6TunnelTrafficSnapshot }> = [];
    for (const [tunnelId, entry] of Object.entries(runtime.tunnels || {})) {
      const snapshot = buildTrafficSnapshot({
        aToB: entry.directions?.aToB,
        bToA: entry.directions?.bToA,
        checkedAt: runtime.checkedAt,
        source: 'topology',
      });
      if (snapshot) snapshotEntries.push({ tunnelId, snapshot });
    }
    await persistSrv6TrafficSnapshots(snapshotEntries);
    res.json(runtime);
  } catch (e) {
    next(e);
  }
});

/** P4：SRv6 配置对账并可选修复 */
srv6Routes.post('/reconcile', async (req, res, next) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (!(role === 'super_admin' || perms.includes('networks.srv6:write'))) {
        return res.status(403).json({ message: '权限不足：需要写入权限 networks.srv6:write' });
      }
    }
    const vrUuid = typeof req.body?.vrUuid === 'string' ? req.body.vrUuid.trim() : undefined;
    const repair = req.body?.repair !== false;
    const report = await reconcileAllSrv6Vrs({ repair, vrUuid });
    await auditSrv6Vr(
      req,
      'SRv6 Reconcile',
      `对账 ${report.scanned} 个 VR，发现问题 ${report.withIssues}，已修复 ${report.repaired}`,
      true,
    );
    res.json(report);
  } catch (e) {
    next(e);
  }
});

/** P4：零隧道时手动将基线对齐为当前 config_json */
srv6Routes.post('/vr/:vrUuid/baseline/reset', async (req, res, next) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (!(role === 'super_admin' || perms.includes('networks.srv6:write'))) {
        return res.status(403).json({ message: '权限不足：需要写入权限 networks.srv6:write' });
      }
    }
    const vrUuid = String(req.params.vrUuid || '').trim();
    if (!vrUuid) {
      res.status(400).json({ message: '缺少 vrUuid' });
      return;
    }
    await forceResetSrv6BaselineFromConfig(vrUuid);
    await auditSrv6Vr(req, 'SRv6 Baseline Reset', `零隧道重置基线：${vrUuid}`, true, vrUuid);
    res.json({ success: true, vrUuid });
  } catch (e: unknown) {
    const err = e as Error & { statusCode?: number };
    if (err?.statusCode === 409 || err?.statusCode === 404) {
      res.status(err.statusCode).json({ message: err.message });
      return;
    }
    next(e);
  }
});

/** 与 IPsec deploy/preview 一致：展示即将下发到设备的配置（库中 JSON 经 stripMeta + sanitize） */
srv6Routes.get('/deploy/preview', async (req: Request, res: Response) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (
        !(
          role === 'super_admin' ||
          perms.includes('networks.srv6:read') ||
          perms.includes('networks.srv6:write')
        )
      ) {
        return res.status(403).json({ message: '权限不足：需要读取权限 networks.srv6:read' });
      }
    }
    const vrId = typeof req.query.vrId === 'string' ? req.query.vrId : '';
    if (!vrId) {
      res.status(400).json({ error: '缺少设备 ID（vrId）' });
      return;
    }

    const record = await vrConfigRepo().findOne({ where: { uuid: vrId } });
    if (!record || !record.config_json) {
      res.status(404).json({ error: '平台库中未找到该 VR 配置' });
      return;
    }

    const config = JSON.parse(record.config_json);
    const cleanConfig = sanitizeConfig(stripMeta(config));
    res.json({ config: cleanConfig });
  } catch (e: any) {
    console.error('[SRV6] deploy/preview failed', e);
    res.status(500).json({ error: e.message || String(e) });
  }
});

/**
 * 将平台库中的 VR 配置推送到 CSMctl（经 vrConfigDeploy：读设备 → 分域 merge → 下发）
 */
srv6Routes.post('/deploy/push', async (req: Request, res: Response) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (!(role === 'super_admin' || perms.includes('networks.srv6:write'))) {
        return res.status(403).json({ message: '权限不足：需要写入权限 networks.srv6:write' });
      }
    }
    const { vrId } = req.body || {};
    if (!vrId || typeof vrId !== 'string') {
      res.status(400).json({ error: '缺少设备 ID（vrId）' });
      return;
    }

    const record = await vrConfigRepo().findOne({ where: { uuid: vrId } });
    if (!record || !record.config_json) {
      res.status(404).json({ error: '平台库中未找到该 VR 配置' });
      return;
    }

    const platformConfig = JSON.parse(record.config_json);
    const acknowledgeDrift = req.body?.acknowledgeDrift === true;
    console.log(`[SRV6] Pushing VR config to CSMctl: ${vrId}`);

    const result = await pushVRConfig({
      vrId,
      domain: 'srv6',
      platformConfig,
      acknowledgeDrift,
    });

    res.json({ status: 200, data: result.deviceResponse, driftWarnings: result.driftWarnings });
  } catch (e: unknown) {
    const { status, body } = mapDeployErrorToResponse(e);
    console.error('[SRV6] deploy/push failed', e);
    res.status(status).json({ error: body.message, code: body.code, conflicts: body.conflicts });
  }
});

/** P3：Hub 多隧道 — 查询某 VR 被哪些存活隧道引用 */
srv6Routes.get('/vr/:vrUuid/hub', async (req, res, next) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (
        !(
          role === 'super_admin' ||
          perms.includes('networks.srv6:read') ||
          perms.includes('networks.srv6:write')
        )
      ) {
        return res.status(403).json({ message: '权限不足：需要读取权限 networks.srv6:read' });
      }
    }
    const vrUuid = String(req.params.vrUuid || '').trim();
    if (!vrUuid) {
      res.status(400).json({ message: '缺少 vrUuid' });
      return;
    }
    const status = await findAliveTunnelsByVr(vrUuid);
    res.json(status);
  } catch (e) {
    next(e);
  }
});

/** P5：查询某 VR 是否被 SRv6 隧道引用（向导保护用；不区分 Hub/Spoke） */
srv6Routes.get('/vr/:vrUuid/references', async (req, res, next) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (
        !(
          role === 'super_admin' ||
          perms.includes('networks.srv6:read') ||
          perms.includes('networks.srv6:write')
        )
      ) {
        return res.status(403).json({ message: '权限不足：需要读取权限 networks.srv6:read' });
      }
    }
    const vrUuid = String(req.params.vrUuid || '').trim();
    if (!vrUuid) {
      res.status(400).json({ message: '缺少 vrUuid' });
      return;
    }
    const refs = await findSrv6TunnelsReferencingVr(vrUuid);
    res.json({ vrUuid, count: refs.length, refs });
  } catch (e) {
    next(e);
  }
});

/** 隧道健康巡检：BGP 公网/私网邻居、SRv6 数据面、CE A → CE B 可达性（附带四端 reconcile） */
srv6Routes.get('/:id/health', async (req, res, next) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (
        !(
          role === 'super_admin' ||
          perms.includes('networks.srv6:read') ||
          perms.includes('networks.srv6:write')
        )
      ) {
        return res.status(403).json({ message: '权限不足：需要读取权限 networks.srv6:read' });
      }
    }
    const id = String(req.params.id || '').trim();
    const tunnel = id ? await repo().findOne({ where: { id } }) : null;
    if (!tunnel) {
      res.status(404).json({ message: '未找到隧道' });
      return;
    }
    const [report, rawTraffic] = await Promise.all([
      buildSrv6TunnelHealth(id),
      sampleSrv6TunnelTrafficSnapshot(tunnel),
    ]);
    if (!report) {
      res.status(404).json({ message: '未找到隧道' });
      return;
    }
    if (rawTraffic) {
      report.trafficSnapshot = { ...rawTraffic, checkedAt: report.checkedAt };
    }
    const verdict = report.verdict ?? evaluateSrv6HealthVerdict(report.steps).verdict;
    // 原生 UPDATE 落库，避免触发 @UpdateDateColumn 变更隧道列表顺序，且不覆盖 status 生命周期
    try {
      await AppDataSource.query(
        `UPDATE "srv6_tunnels" SET "lastHealthReportJson" = ?, "lastHealthStatus" = ?, "lastHealthCheckedAt" = ? WHERE "id" = ?`,
        [JSON.stringify(report), verdict, report.checkedAt, report.tunnelId],
      );
    } catch (saveErr) {
      srv6Log.warn(
        `保存 SRv6 隧道 ${report.tunnelId} 巡检结果失败（已返回本次报告）:`,
        saveErr instanceof Error ? saveErr.message : String(saveErr),
      );
    }
    if (report.trafficSnapshot) {
      await persistSrv6TrafficSnapshots([
        { tunnelId: report.tunnelId, snapshot: report.trafficSnapshot },
      ]);
    }
    res.json({ code: 200, msg: 'ok', data: report });
  } catch (e) {
    next(e);
  }
});

// 获取单条：根据 ID 获取隧道详情
srv6Routes.get('/:id', async (req, res, next) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (
        !(
          role === 'super_admin' ||
          perms.includes('networks.srv6:read') ||
          perms.includes('networks.srv6:write')
        )
      ) {
        return res.status(403).json({ message: '权限不足：需要读取权限 networks.srv6:read' });
      }
    }
    const id = String(req.params.id);
    const item = await repo().findOne({ where: { id } });
    if (!item) {
      res.status(404).json({ message: '未找到隧道' });
      return;
    }
    const { haIndex, healthStatusByVr, haRuntimeIndex } = await loadSrv6RuntimeContext([item]);
    const [presented] = presentSrv6TunnelsWithLiveHa([item], haIndex);
    res.json({
      ...presented,
      ...buildSrv6TunnelRuntimeProjection(item, healthStatusByVr, haRuntimeIndex),
    });
  } catch (e) {
    next(e);
  }
});

/**
 * 显式复位生命周期 error → available（需 write）。
 * 仅当平台配置健康为 ok 时允许，避免 GET 列表静默写库。
 */
srv6Routes.post('/:id/clear-lifecycle-error', async (req, res, next) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (!(role === 'super_admin' || perms.includes('networks.srv6:write'))) {
        return res.status(403).json({ message: '权限不足：需要写入权限 networks.srv6:write' });
      }
    }
    const id = String(req.params.id);
    const item = await repo().findOne({ where: { id } });
    if (!item) {
      res.status(404).json({ message: '未找到隧道' });
      return;
    }
    if (item.status !== SRv6Status.ERROR) {
      res.json({ success: true, status: item.status, cleared: false });
      return;
    }
    const summaries = await buildSrv6TunnelHealthSummaries([item]);
    if (summaries[item.id]?.configHealth !== 'ok') {
      res.status(409).json({
        message: `配置健康未通过，不能复位生命周期：${summaries[item.id]?.message || '未知'}`,
      });
      return;
    }
    item.status = SRv6Status.AVAILABLE;
    await repo().save(item);
    await auditSrv6Tunnel(
      req,
      'SRv6 Clear Lifecycle Error',
      `复位隧道生命周期：${item.name} error → available`,
      true,
      id,
    );
    res.json({ success: true, status: item.status, cleared: true });
  } catch (e) {
    next(e);
  }
});

// 删除：必须回退平台库并 push 设备（R1，见 ibr-instance-delete-lifecycle.md §19.1）
srv6Routes.delete('/:id', async (req, res, next) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (!(role === 'super_admin' || perms.includes('networks.srv6:write'))) {
        return res.status(403).json({ message: '权限不足：需要写入权限 networks.srv6:write' });
      }
    }
    const id = String(req.params.id);
    const item = await repo().findOne({ where: { id } });
    if (!item) {
      res.status(404).json({ message: '未找到隧道' });
      return;
    }

    if (queryFlagOff(req.query.revertPlatform) || queryFlagOff(req.query.revertDevice)) {
      res.status(400).json({
        message: '删除隧道必须回退平台账本并下发设备，不再支持仅删除平台',
      });
      return;
    }

    try {
      const result = await deleteSrv6TunnelWithRevert(item);
      await auditSrv6Tunnel(
        req,
        'SRv6 Delete Tunnel',
        `删除隧道：${item.name}（回退平台=true，回退设备=true）`,
        true,
        id,
      );
      res.json({ success: true, ...result });
    } catch (e: any) {
      await auditSrv6Tunnel(
        req,
        'SRv6 Delete Tunnel',
        `删除失败：${item.name} — ${e?.message || '未知错误'}`,
        false,
        id,
      );
      const code = e?.statusCode === 400 || e?.statusCode === 409 ? e.statusCode : 500;
      res.status(code).json({
        message: e?.message || '删除失败',
        warnings: e?.warnings,
      });
    }
  } catch (e) {
    next(e);
  }
});

export default srv6Routes;
