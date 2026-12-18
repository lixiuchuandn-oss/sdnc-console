import { In } from 'typeorm';
import { AppDataSource } from '../../config/database';
import { getSystemSetting } from '../../config/systemSettings';
import { ACLGroup } from '../../entities/vRouter/ACLGroup';
import { ACLGroupBinding } from '../../entities/vRouter/ACLGroupBinding';
import { ACLRule } from '../../entities/vRouter/ACLRule';
import { NATAddressGroup } from '../../entities/vRouter/NATAddressGroup';
import { NATStaticMapping } from '../../entities/vRouter/NATStaticMapping';
import { VRCacheBasic } from '../../entities/vRouter/VRCacheBasic';
import { VRCacheDevice } from '../../entities/vRouter/VRCacheDevice';
import { VRCacheExtended } from '../../entities/vRouter/VRCacheExtended';
import { VRConfig } from '../../entities/vRouter/VRConfig';
import {
  configSemanticEqual,
  diffConfigSemantic,
  formatConfigSemanticDiffs,
  isSemanticEmpty,
} from '../../utils/configSemanticEqual';
import { extractRoleFromVr2Config } from './ibrVrRoleResolve';
import { listVrInstanceBinders, type VrInstanceBinder } from './vrInstanceBinders';
import { hasPlatformRole, parseRolePreSnapshot } from './rolePreSnapshot';
import { assertCsmUpdateSuccess, stripMeta } from './vrConfigDeploy';
import { ibrLocalWebClient } from './ibrLocalWebClient';
import {
  fetchAllVR1RowsFromCsm,
  fetchAllVR3RowsFromCsm,
  getVR2QueryResult,
  unregisterVrFromCsm,
  vrController,
  type FetchAllVrRowsFromCsmResult,
} from './vrController';
import { isVr2MissingBizError } from './vr2ConfigErrors';

export type VrInstanceDeleteReason =
  | 'binders'
  | 'drift'
  | 'not_applied'
  | 'csm_update'
  | 'device_read'
  | 'no_snapshot'
  | 'not_offline_removable';

export type VrOfflineRemoveReason = 'identity_replaced' | 'quiet_timeout';

export type VrDeviceIdentityCheck =
  | 'replaced'
  | 'same_identity_alive'
  | 'unreachable'
  | 'no_mgmt_ip'
  | 'unsupported';

export type VrOfflineRemoveVerdict = {
  removable: boolean;
  reason: VrOfflineRemoveReason | null;
  deviceIdentityCheck: VrDeviceIdentityCheck | null;
  quietMinutes: number | null;
  targetCreateDate: unknown;
  vr3UpdateDate: unknown;
  thresholdMinutes: number;
  managementIp?: string | null;
};

export class VrInstanceDeleteError extends Error {
  statusCode: number;
  reason: VrInstanceDeleteReason;
  binders?: VrInstanceBinder[];
  conflicts?: VrInstanceDeleteConflict[];
  offlineVerdict?: VrOfflineRemoveVerdict;

  constructor(
    message: string,
    options: {
      statusCode?: number;
      reason: VrInstanceDeleteReason;
      binders?: VrInstanceBinder[];
      conflicts?: VrInstanceDeleteConflict[];
      offlineVerdict?: VrOfflineRemoveVerdict;
    },
  ) {
    super(message);
    this.name = 'VrInstanceDeleteError';
    this.statusCode = options.statusCode ?? 409;
    this.reason = options.reason;
    this.binders = options.binders;
    this.conflicts = options.conflicts;
    this.offlineVerdict = options.offlineVerdict;
  }
}

export type VrInstanceDeleteConflict = {
  kind: 'DOMAIN_OVERWRITE';
  key: string;
  message: string;
};

export type VrInstanceDeletePreview = {
  uuid: string;
  binders: VrInstanceBinder[];
  hasSnapshot: boolean;
  /** 是否可走 R1.2 失联摘除（不碰设备配置） */
  offlineRemovable?: boolean;
  offlineReason?: VrOfflineRemoveReason | null;
  deviceIdentityCheck?: VrDeviceIdentityCheck | null;
  offlineBlockedBySameIdentity?: boolean;
  quietMinutes?: number | null;
  targetCreateDate?: unknown;
  vr3UpdateDate?: unknown;
  /** 仅注册、未设角色、VR2 业务为空：可直接从列表移除，不回退设备 */
  neverConfigured: boolean;
  deviceReverted: boolean;
  conflicts: VrInstanceDeleteConflict[];
  applied?: string | null;
};

const DEFAULT_APPLIED_TIMEOUT_MS = 90_000;
const DEFAULT_POLL_MS = 2_000;

const sleepDefault = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const readApplied = (config: unknown): string => {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return '';
  return String((config as Record<string, unknown>).report_config_status ?? '').trim().toLowerCase();
};

const snapshotEqualsLive = (live: unknown, snapshot: Record<string, unknown>): boolean =>
  configSemanticEqual(stripMeta(live), snapshot);

type Vr2Live = Awaited<ReturnType<typeof getVR2QueryResult>>;

const VR2_IDENTITY_KEYS = new Set(['uuid', 'name', 'id']);

const leftoverDeleteError = () =>
  new VrInstanceDeleteError('当前无法删除该实例。请先到专家模式或设备侧清理后再试。', {
    reason: 'no_snapshot',
  });

const vr2HasRole = (config: unknown): boolean => {
  if (!config) return false;
  return Boolean(extractRoleFromVr2Config(config) || extractRoleFromVr2Config(stripMeta(config)));
};

/** 去掉身份字段与空 role 后，VR2 是否没有业务配置 */
const isVr2BusinessEmpty = (config: unknown): boolean => {
  if (config == null || typeof config !== 'object' || Array.isArray(config)) return true;
  const rest: Record<string, unknown> = { ...stripMeta(config) };
  for (const key of VR2_IDENTITY_KEYS) {
    delete rest[key];
  }
  if (!String(rest.role ?? '').trim()) delete rest.role;
  return isSemanticEmpty(rest);
};

const throwIfVr2Unreadable = (live: Vr2Live): void => {
  if (!live.transportError) return;
  throw new VrInstanceDeleteError('暂时无法读取实例状态，请稍后重试。', {
    statusCode: 503,
    reason: 'device_read',
  });
};

const throwIfVr2BizUncertain = (live: Vr2Live): void => {
  if (!live.csmBizError || isVr2MissingBizError(live.csmBizError)) return;
  throw new VrInstanceDeleteError('暂时无法读取实例状态，请稍后重试。', {
    statusCode: 503,
    reason: 'device_read',
  });
};

/** 无快照时：从未设角色且 VR2 为空 → 可删；否则视为存量残留，拒绝 */
async function resolveNeverConfiguredState(
  row: { role?: string | null } | null | undefined,
  id: string,
): Promise<'never_configured' | 'leftover'> {
  if (hasPlatformRole(row)) return 'leftover';
  const live = await getVR2QueryResult(id);
  throwIfVr2Unreadable(live);
  throwIfVr2BizUncertain(live);
  if (vr2HasRole(live.config)) return 'leftover';
  if (isVr2MissingBizError(live.csmBizError) || live.config == null || isVr2BusinessEmpty(live.config)) {
    return 'never_configured';
  }
  return 'leftover';
}

const diffsToConflicts = (live: unknown, snapshot: Record<string, unknown>): VrInstanceDeleteConflict[] => {
  const diffs = diffConfigSemantic(stripMeta(live), snapshot);
  if (!diffs.length) return [];
  const detail = formatConfigSemanticDiffs(diffs, {
    leftLabel: '当前',
    rightLabel: '恢复目标',
    limit: 8,
  });
  return [
    {
      kind: 'DOMAIN_OVERWRITE',
      key: diffs[0]?.path || '$',
      message: `确认后将覆盖当前设备配置。${detail}`,
    },
  ];
};

export type VrOfflineDetectOptions = {
  now?: () => number;
  fetchLiveVr1?: () => Promise<FetchAllVrRowsFromCsmResult>;
  fetchLiveVr3?: () => Promise<FetchAllVrRowsFromCsmResult>;
  probeDeviceIdentity?: (
    managementIp: string,
  ) => Promise<{ uuid: string; name?: string; registration_status?: string }>;
  vrConfigRow?: { managementIp?: string | null } | null;
};

export async function previewVrInstanceDelete(
  uuid: string,
  options?: VrOfflineDetectOptions,
): Promise<VrInstanceDeletePreview> {
  const id = String(uuid || '').trim();
  if (!id) {
    throw new VrInstanceDeleteError('缺少 uuid', { statusCode: 400, reason: 'device_read' });
  }
  const binders = await listVrInstanceBinders(id);
  const row = await AppDataSource.getRepository(VRConfig).findOne({ where: { uuid: id } });
  const snapshot = parseRolePreSnapshot(row?.rolePreSnapshot);
  const hasSnapshot = Boolean(snapshot);
  if (binders.length) {
    return {
      uuid: id,
      binders,
      hasSnapshot,
      offlineRemovable: false,
      offlineReason: null,
      deviceIdentityCheck: null,
      offlineBlockedBySameIdentity: false,
      quietMinutes: null,
      targetCreateDate: null,
      vr3UpdateDate: null,
      neverConfigured: false,
      deviceReverted: false,
      conflicts: [],
    };
  }

  // R1.2 失联实例统一摘除判定：实时拉取 CSMCTL VR1/VR3 + 设备口核验快速通道 / 30 分钟静默老化兜底
  const verdict = await detectOfflineRemovableInstance(id, { ...options, vrConfigRow: row });
  const offlineFields = {
    offlineRemovable: verdict.removable,
    offlineReason: verdict.reason,
    deviceIdentityCheck: verdict.deviceIdentityCheck,
    offlineBlockedBySameIdentity:
      !verdict.removable && verdict.deviceIdentityCheck === 'same_identity_alive',
    quietMinutes: verdict.quietMinutes,
    targetCreateDate: verdict.targetCreateDate,
    vr3UpdateDate: verdict.vr3UpdateDate,
  };

  if (verdict.removable) {
    return {
      uuid: id,
      binders,
      hasSnapshot,
      ...offlineFields,
      neverConfigured: false,
      deviceReverted: false,
      conflicts: [],
    };
  }

  if (!snapshot) {
    const neverConfigured = (await resolveNeverConfiguredState(row, id)) === 'never_configured';
    return {
      uuid: id,
      binders,
      hasSnapshot: false,
      ...offlineFields,
      neverConfigured,
      deviceReverted: false,
      conflicts: [],
    };
  }

  const live = await getVR2QueryResult(id);
  throwIfVr2Unreadable(live);
  const liveConfig = live.config;
  const applied = readApplied(liveConfig) || null;
  if (!liveConfig) {
    return {
      uuid: id,
      binders,
      hasSnapshot: true,
      ...offlineFields,
      neverConfigured: false,
      deviceReverted: false,
      conflicts: [
        {
          kind: 'DOMAIN_OVERWRITE',
          key: '$',
          message: '当前设备配置读不到，确认后将覆盖为删除前状态',
        },
      ],
      applied,
    };
  }
  return {
    uuid: id,
    binders,
    hasSnapshot: true,
    ...offlineFields,
    neverConfigured: false,
    deviceReverted: false,
    conflicts: diffsToConflicts(liveConfig, snapshot),
    applied,
  };
}

export async function cleanupVrPlatformRows(uuid: string): Promise<void> {
  const id = String(uuid || '').trim();
  if (!id) return;
  await AppDataSource.getRepository(ACLRule).delete({ vrId: id });
  await AppDataSource.getRepository(ACLGroupBinding).delete({ vrId: id });
  await AppDataSource.getRepository(ACLGroup).delete({ vrId: id });
  const natGroups = await AppDataSource.getRepository(NATAddressGroup).find({ where: { vrId: id } });
  const natGroupIds = natGroups.map((g) => g.id).filter(Boolean);
  if (natGroupIds.length) {
    await AppDataSource.getRepository(NATStaticMapping).delete({ addressGroupId: In(natGroupIds) });
  }
  await AppDataSource.getRepository(NATAddressGroup).delete({ vrId: id });
  await AppDataSource.getRepository(VRConfig).delete({ uuid: id });
  await AppDataSource.getRepository(VRCacheBasic).delete({ uuid: id });
  await AppDataSource.getRepository(VRCacheExtended).delete({ uuid: id });
  await AppDataSource.getRepository(VRCacheDevice).delete({ uuid: id });
}

/* ------------------------------------------------------------------ */
/* 失联实例统一强制摘除（docs/ibr-orphan-instance-removal.md）           */
/* ------------------------------------------------------------------ */

export const DEFAULT_OFFLINE_QUIET_MINUTES = 30;
export const MIN_OFFLINE_QUIET_MINUTES = 5;
export const MAX_OFFLINE_QUIET_MINUTES = 43_200;

export const getOfflineRemoveThresholdMinutes = (): number => {
  const n = Number(getSystemSetting('ibr.offline_remove.quiet_minutes'));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_OFFLINE_QUIET_MINUTES;
  return Math.min(MAX_OFFLINE_QUIET_MINUTES, Math.max(MIN_OFFLINE_QUIET_MINUTES, Math.floor(n)));
};

/** 与前端 getVrHealthStatusKey 同口径 */
export const normalizeVrHealthKey = (raw: unknown): 'running' | 'warning' | 'stopped' | 'unknown' => {
  const v = String(raw ?? '').trim().toLowerCase();
  if (['healthy', 'running', 'ok', 'online', 'active'].includes(v)) return 'running';
  if (['warning', 'degraded'].includes(v)) return 'warning';
  if (['error', 'failed', 'unhealthy', 'offline', 'stopped'].includes(v)) return 'stopped';
  return 'unknown';
};

/**
 * 规整 ISO 日期时间字符串，不依赖 V8 的宽松解析：
 * - 末尾 ±HHMM 偏移 -> ±HH:MM（ECMAScript 规范只保证带冒号的写法）
 * - 日期时间不带偏移 -> 按 UTC 处理（补 Z），避免服务器本机时区造成小时级偏差
 * 纯日期（YYYY-MM-DD）与其它格式原样返回。
 */
export const normalizeIsoOffset = (s: string): string => {
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) return s;
  if (/[+-]\d{4}$/.test(s)) return s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  if (/(Z|[+-]\d{2}:\d{2})$/i.test(s)) return s;
  return `${s}Z`;
};

/** 兼容数字毫秒、ISO 字符串、Mongo 扩展 JSON { $date }；无法解析返回 null */
export const parseVrTimestampMs = (raw: unknown): number | null => {
  if (raw == null || raw === '') return null;
  let v: unknown = raw;
  if (typeof v === 'object' && v !== null && '$date' in (v as Record<string, unknown>)) {
    v = (v as { $date: unknown }).$date;
  }
  if (v instanceof Date) {
    const t = v.getTime();
    return Number.isNaN(t) ? null : t;
  }
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const t = new Date(normalizeIsoOffset(s)).getTime();
    return Number.isNaN(t) ? null : t;
  }
  return null;
};

/** 从 MongoDB 24 位 hex ObjectId（支持 `{ $oid }`）前 8 位提取文档插入时间（毫秒） */
export const parseMongoObjectIdMs = (raw: unknown): number | null => {
  let v: unknown = raw;
  if (typeof v === 'object' && v !== null && '$oid' in (v as Record<string, unknown>)) {
    v = (v as { $oid: unknown }).$oid;
  }
  const s = String(v ?? '').trim();
  if (!/^[0-9a-fA-F]{24}$/.test(s)) return null;
  const seconds = Number.parseInt(s.slice(0, 8), 16);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
};

const rowUuid = (row: Record<string, unknown>): string =>
  String(row.uuid ?? row.id ?? row.vm_id ?? '').trim();

const parseCachedManagementIp = (data: unknown): string => {
  if (!data) return '';
  try {
    const parsed = typeof data === 'string' ? JSON.parse(data) : data;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as { managementIp?: unknown; management_ip?: unknown };
      return String(rec.management_ip ?? rec.managementIp ?? '').trim();
    }
  } catch {
    /* ignore */
  }
  return '';
};

const resolveManagementIpFromPlatformCache = async (
  id: string,
  row?: { managementIp?: string | null } | null,
): Promise<string> => {
  const direct = String(row?.managementIp ?? '').trim();
  if (direct) return direct;
  try {
    const devRow = await AppDataSource.getRepository(VRCacheDevice).findOne({ where: { uuid: id } });
    const ip = parseCachedManagementIp(devRow?.data);
    if (ip) return ip;
  } catch {
    /* ignore */
  }
  try {
    const basicRow = await AppDataSource.getRepository(VRCacheBasic).findOne({ where: { uuid: id } });
    const ip = parseCachedManagementIp(basicRow?.data);
    if (ip) return ip;
  } catch {
    /* ignore */
  }
  return '';
};

const resolveTargetManagementIp = async (
  id: string,
  vr1Row: Record<string, unknown>,
  vrConfigRow?: { managementIp?: string | null } | null,
): Promise<string> => {
  const fromConfig = String(vrConfigRow?.managementIp ?? '').trim();
  if (fromConfig) return fromConfig;
  if (vrConfigRow === undefined) {
    try {
      const row = await AppDataSource.getRepository(VRConfig).findOne({ where: { uuid: id } });
      const ip = String(row?.managementIp ?? '').trim();
      if (ip) return ip;
    } catch {
      /* ignore */
    }
  }
  try {
    const devRow = await AppDataSource.getRepository(VRCacheDevice).findOne({ where: { uuid: id } });
    if (devRow?.data) {
      const parsed = typeof devRow.data === 'string' ? JSON.parse(devRow.data) : devRow.data;
      const ip = String((parsed as { managementIp?: unknown })?.managementIp ?? '').trim();
      if (ip) return ip;
    }
  } catch {
    /* ignore */
  }
  return String(vr1Row.management_ip ?? vr1Row.managementIp ?? '').trim();
};

const fetchLiveVrListsOrThrow = async (
  options?: VrOfflineDetectOptions,
): Promise<{ vr1Rows: Record<string, unknown>[]; vr3Rows: Record<string, unknown>[] }> => {
  const loadVr1 = options?.fetchLiveVr1 ?? (() => fetchAllVR1RowsFromCsm(1000));
  const loadVr3 = options?.fetchLiveVr3 ?? (() => fetchAllVR3RowsFromCsm(1000));
  let vr1Res: FetchAllVrRowsFromCsmResult;
  let vr3Res: FetchAllVrRowsFromCsmResult;
  try {
    [vr1Res, vr3Res] = await Promise.all([loadVr1(), loadVr3()]);
  } catch {
    throw new VrInstanceDeleteError('暂时无法读取实例状态，请稍后重试。', {
      statusCode: 503,
      reason: 'device_read',
    });
  }
  if (vr1Res.bizError || vr3Res.bizError) {
    throw new VrInstanceDeleteError('暂时无法读取实例状态，请稍后重试。', {
      statusCode: 503,
      reason: 'device_read',
    });
  }
  return {
    vr1Rows: (Array.isArray(vr1Res.rows) ? vr1Res.rows : []) as Record<string, unknown>[],
    vr3Rows: (Array.isArray(vr3Res.rows) ? vr3Res.rows : []) as Record<string, unknown>[],
  };
};

/**
 * R1.2 统一失联实例摘除判定：
 * 1. 实时并发拉取 CSMCTL VR1 + VR3（失败抛 503 device_read）；
 * 2. 实时 VR1 健康状态必须为 stopped（warning/unknown 一律不放行）；
 * 3. 若有 managementIp，探测设备身份（2s）：
 *    - 本机 uuid 为空或与目标不一致 → identity_replaced，0 等待放行；
 *    - 本机 uuid 与目标一致 → 标记 same_identity_alive，在静默阈值内保护活机（继续走第 4 步）；
 * 4. 统一回落实时 VR3 updateDate 静默老化（默认 ≥ 30 分钟）：
 *    - same_identity_alive 且静默未达阈值（或 VR3 无时间）→ 拒绝强删，避免误删活机；
 *    - 静默 ≥ 阈值（含设备不可达、无管理 IP、404 或数据面/代理停服但管理口仍留旧 uuid）→ quiet_timeout 放行。
 */
export async function detectOfflineRemovableInstance(
  uuid: string,
  options?: VrOfflineDetectOptions,
): Promise<VrOfflineRemoveVerdict> {
  const id = String(uuid || '').trim();
  const thresholdMinutes = getOfflineRemoveThresholdMinutes();
  const emptyVerdict: VrOfflineRemoveVerdict = {
    removable: false,
    reason: null,
    deviceIdentityCheck: null,
    quietMinutes: null,
    targetCreateDate: null,
    vr3UpdateDate: null,
    thresholdMinutes,
  };
  if (!id) return emptyVerdict;

  const { vr1Rows, vr3Rows } = await fetchLiveVrListsOrThrow(options);
  const selfVr1 = vr1Rows.find((r) => rowUuid(r) === id);
  if (!selfVr1) return emptyVerdict;

  const targetCreateDate =
    selfVr1.createDate ??
    selfVr1.create_time ??
    parseMongoObjectIdMs(selfVr1.id ?? selfVr1._id) ??
    null;

  const selfVr3 = vr3Rows.find((r) => rowUuid(r) === id);
  const vr3UpdateDate = selfVr3?.updateDate ?? selfVr3?.update_time ?? null;
  const updateMs = parseVrTimestampMs(vr3UpdateDate);
  const nowMs = (options?.now ?? Date.now)();
  const quietMinutes = updateMs != null ? Math.max(0, Math.floor((nowMs - updateMs) / 60_000)) : null;

  const base: VrOfflineRemoveVerdict = {
    removable: false,
    reason: null,
    deviceIdentityCheck: null,
    quietMinutes,
    targetCreateDate,
    vr3UpdateDate,
    thresholdMinutes,
  };

  const health = normalizeVrHealthKey(
    selfVr1.health_status ?? selfVr1.healthStatus ?? selfVr1.status,
  );
  if (health !== 'stopped') return base;

  const managementIp = await resolveTargetManagementIp(id, selfVr1, options?.vrConfigRow);
  base.managementIp = managementIp || null;

  let deviceCheck: VrDeviceIdentityCheck = 'no_mgmt_ip';
  if (managementIp) {
    const probe =
      options?.probeDeviceIdentity ??
      ((ip: string) => ibrLocalWebClient.getRegistrationIdentityStatus(ip, 2_000));
    try {
      const identity = await probe(managementIp);
      const localUuid = String(identity?.uuid ?? '').trim();
      if (!localUuid || localUuid !== id) {
        return {
          ...base,
          removable: true,
          reason: 'identity_replaced',
          deviceIdentityCheck: 'replaced',
        };
      }
      deviceCheck = 'same_identity_alive';
    } catch (err: unknown) {
      const status = (err as { statusCode?: number })?.statusCode;
      deviceCheck = status === 404 ? 'unsupported' : 'unreachable';
    }
  }

  base.deviceIdentityCheck = deviceCheck;
  if (quietMinutes == null) return base;
  if (quietMinutes >= thresholdMinutes) {
    return {
      ...base,
      removable: true,
      reason: 'quiet_timeout',
    };
  }
  return base;
}

/**
 * 失联摘除：仅注销 CSMCTL 与清理平台记录，不下发设备、不回写设备。
 */
async function forceRemoveOfflineInstance(
  id: string,
): Promise<{
  uuid: string;
  deviceReverted: boolean;
  alreadyGone?: boolean;
  registrationFinishCleared: boolean;
  deviceIdentityCleared: boolean;
}> {
  let alreadyGone = false;
  try {
    alreadyGone = (await unregisterVrFromCsm(id)) === 'already_gone';
  } catch (err: unknown) {
    throw new VrInstanceDeleteError(err instanceof Error ? err.message : String(err), {
      statusCode: 502,
      reason: 'csm_update',
    });
  }
  await cleanupVrPlatformRows(id);
  return {
    uuid: id,
    deviceReverted: false,
    alreadyGone,
    registrationFinishCleared: false,
    deviceIdentityCleared: false,
  };
}

async function waitUntilApplied(
  uuid: string,
  snapshot: Record<string, unknown>,
  options: { timeoutMs: number; pollMs: number; sleep: (ms: number) => Promise<unknown> },
): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  while (Date.now() <= deadline) {
    const live = await getVR2QueryResult(uuid);
    const bodyMatches = Boolean(live.config) && snapshotEqualsLive(live.config, snapshot);
    if (!live.transportError && bodyMatches && readApplied(live.config) === 'applied') return;
    if (Date.now() + options.pollMs > deadline) break;
    await options.sleep(options.pollMs);
  }
  throw new VrInstanceDeleteError('设备尚未完成恢复，实例仍在，请稍后重试。', {
    statusCode: 409,
    reason: 'not_applied',
  });
}

function assertCsmAccepted(respData: unknown): void {
  try {
    assertCsmUpdateSuccess(respData);
  } catch (err: unknown) {
    throw new VrInstanceDeleteError(err instanceof Error ? err.message : String(err), {
      statusCode: 409,
      reason: 'csm_update',
    });
  }
}

async function unregisterAndCleanupPlatform(
  id: string,
  row: { managementIp?: string | null } | null | undefined,
  options: {
    resetDeviceIdentity?: (params: { uuid: string; managementIp: string }) => Promise<unknown>;
    clearDeviceRegistration?: (params: { uuid: string; managementIp: string }) => Promise<unknown>;
  } | undefined,
  deviceReverted: boolean,
): Promise<{
  uuid: string;
  deviceReverted: boolean;
  alreadyGone?: boolean;
  registrationFinishCleared: boolean;
  deviceIdentityCleared: boolean;
  registrationClearError?: string;
}> {
  let alreadyGone = false;
  try {
    alreadyGone = (await unregisterVrFromCsm(id)) === 'already_gone';
  } catch (err: unknown) {
    throw new VrInstanceDeleteError(err instanceof Error ? err.message : String(err), {
      statusCode: 502,
      reason: 'csm_update',
    });
  }

  // 必须在 cleanupVrPlatformRows 清库前提取管理口 IP（兼容 VRConfig 缺失而缓存表仍保留 IP 的场景）。
  const managementIp = await resolveManagementIpFromPlatformCache(id, row);
  let deviceIdentityCleared = false;
  let registrationClearError: string | undefined;

  // 先清平台管理口记录，再清除设备注册身份（先写空 registervr.conf，再清 .registration_finish，不补报 managementIp）。
  await cleanupVrPlatformRows(id);

  if (!managementIp) {
    registrationClearError = '无管理口地址，未清除设备本地注册身份';
  } else {
    try {
      const reset =
        options?.resetDeviceIdentity ??
        options?.clearDeviceRegistration ??
        ((params: { uuid: string; managementIp: string }) =>
          ibrLocalWebClient.resetRegistrationIdentity(params.managementIp, params.uuid));
      const cleared = await reset({ uuid: id, managementIp });
      if (cleared && typeof cleared === 'object' && (cleared as { ok?: boolean }).ok === false) {
        throw new Error(
          String((cleared as { error?: string }).error || '设备未清除注册身份'),
        );
      }
      deviceIdentityCleared = true;
    } catch (err: unknown) {
      registrationClearError = err instanceof Error ? err.message : String(err);
    }
  }
  return {
    uuid: id,
    deviceReverted,
    alreadyGone,
    registrationFinishCleared: deviceIdentityCleared,
    deviceIdentityCleared,
    ...(registrationClearError ? { registrationClearError } : {}),
  };
}

export async function deleteVrInstance(
  uuid: string,
  options?: {
    acknowledgeDrift?: boolean;
    /** 用户已二次确认「失联实例摘除」；后端仍会实时重判，不成立则 409 not_offline_removable */
    forceOfflineRemove?: boolean;
    /** 测试注入：判定里的时钟与外部查询 */
    offlineNow?: () => number;
    fetchLiveVr1?: () => Promise<FetchAllVrRowsFromCsmResult>;
    fetchLiveVr3?: () => Promise<FetchAllVrRowsFromCsmResult>;
    probeDeviceIdentity?: (
      managementIp: string,
    ) => Promise<{ uuid: string; name?: string; registration_status?: string }>;
    appliedTimeoutMs?: number;
    pollMs?: number;
    sleep?: (ms: number) => Promise<unknown>;
    /** 常规删除注销成功后回写设备清除身份。缺省走 local-web reset-identity；测试可注入。 */
    resetDeviceIdentity?: (params: { uuid: string; managementIp: string }) => Promise<unknown>;
    clearDeviceRegistration?: (params: { uuid: string; managementIp: string }) => Promise<unknown>;
  },
): Promise<{
  uuid: string;
  deviceReverted: boolean;
  alreadyGone?: boolean;
  registrationFinishCleared: boolean;
  deviceIdentityCleared: boolean;
  registrationClearError?: string;
  offlineReason?: VrOfflineRemoveReason;
  deviceIdentityCheck?: VrDeviceIdentityCheck | null;
  vr3UpdateDate?: unknown;
  quietMinutes?: number | null;
  thresholdMinutes?: number;
}> {
  const id = String(uuid || '').trim();
  if (!id) {
    throw new VrInstanceDeleteError('缺少 uuid', { statusCode: 400, reason: 'device_read' });
  }

  const binders = await listVrInstanceBinders(id);
  if (binders.length) {
    throw new VrInstanceDeleteError('该实例仍被其它业务引用，请先处理后再删除', {
      reason: 'binders',
      binders,
    });
  }

  if (options?.forceOfflineRemove) {
    const verdict = await detectOfflineRemovableInstance(id, {
      now: options.offlineNow,
      fetchLiveVr1: options.fetchLiveVr1,
      fetchLiveVr3: options.fetchLiveVr3,
      probeDeviceIdentity: options.probeDeviceIdentity,
    });
    if (!verdict.removable || !verdict.reason) {
      throw new VrInstanceDeleteError('实例状态已变化，请刷新后重试。', {
        statusCode: 409,
        reason: 'not_offline_removable',
        offlineVerdict: verdict,
      });
    }
    const removed = await forceRemoveOfflineInstance(id);
    return {
      ...removed,
      offlineReason: verdict.reason,
      deviceIdentityCheck: verdict.deviceIdentityCheck,
      vr3UpdateDate: verdict.vr3UpdateDate,
      quietMinutes: verdict.quietMinutes,
      thresholdMinutes: verdict.thresholdMinutes,
    };
  }

  const row = await AppDataSource.getRepository(VRConfig).findOne({ where: { uuid: id } });
  const snapshot = parseRolePreSnapshot(row?.rolePreSnapshot);

  if (!snapshot) {
    const state = await resolveNeverConfiguredState(row, id);
    if (state !== 'never_configured') {
      throw leftoverDeleteError();
    }
    return unregisterAndCleanupPlatform(id, row, options, false);
  }

  const live = await getVR2QueryResult(id);
  throwIfVr2Unreadable(live);
  const liveConfig = live.config;
  const equal = liveConfig ? snapshotEqualsLive(liveConfig, snapshot) : false;
  const conflicts = liveConfig
    ? diffsToConflicts(liveConfig, snapshot)
    : [
        {
          kind: 'DOMAIN_OVERWRITE' as const,
          key: '$',
          message: '当前设备配置读不到，确认后将覆盖为删除前状态',
        },
      ];
  if (!equal && conflicts.length && !options?.acknowledgeDrift) {
    throw new VrInstanceDeleteError('当前设备配置与删除后目标不一致，确认后将覆盖', {
      reason: 'drift',
      conflicts,
    });
  }

  if (!equal) {
    const resp = await vrController.updateVRConfig(id, { ...snapshot, uuid: id });
    assertCsmAccepted(resp.data);
  }

  await waitUntilApplied(id, snapshot, {
    timeoutMs: options?.appliedTimeoutMs ?? DEFAULT_APPLIED_TIMEOUT_MS,
    pollMs: options?.pollMs ?? DEFAULT_POLL_MS,
    sleep: options?.sleep ?? sleepDefault,
  });

  return unregisterAndCleanupPlatform(id, row, options, true);
}
