import { AppDataSource } from '../../config/database';
import { VRConfig } from '../../entities/vRouter/VRConfig';
import {
  CONFIG_META_KEYS,
  configSemanticEqual,
  diffConfigSemantic,
  formatConfigSemanticDiffs,
  hasDestructiveSemanticDiff,
} from '../../utils/configSemanticEqual';
import { logger } from '../../utils/logger';
import {
  SRV6_FOREIGN_TOP_KEYS,
  collectDomainIfaceDriftTargets,
  getDomainDeployTopKeys,
  getDomainDriftPolicy,
  isIfaceArrayKey,
  mergeDomainIfaceFieldsOnOverlay,
  omitNonSrv6IfaceFields,
  overlayDomainSlice,
  pickDomainDeploySlice,
  preserveDeviceForeignIfaceFieldsOnSrv6Overlay,
} from '../../utils/vrConfigDomains';
import { vrConfigWriteLockKey, withSqliteWriteLock } from '../../utils/sqliteWriteLock';
import { sanitizeIpv6RouteItemForDevice } from '../../utils/ipv6LinkLocal';
import { vrController } from './vrController';

const deployLog = logger.child('VR-Config-Deploy');

export type VrConfigDeployDomain = 'acl' | 'nat' | 'ipsec' | 'srv6' | 'vrrp';

/**
 * SRv6 隧道贡献可单独「长出」的顶层 key（基线未必有）。
 * 平台意图缺省这些 key 时必须显式清空设备，禁止「缺 key = 保留设备」。
 * 目前仅 ipv6_route（SID/64 + VRF ::/0）；其它贡献项挂在基线已有的 bgp 下，整 key 覆盖即可回退。
 */
export const SRV6_CONTRIBUTION_INTRODUCED_TOP_KEYS: ReadonlyArray<{
  key: string;
  empty: unknown;
}> = [{ key: 'ipv6_route', empty: [] }];

const META_KEYS = CONFIG_META_KEYS;

export type VrConfigJson = Record<string, unknown>;

export class VrConfigDeployError extends Error {
  statusCode?: number;
  conflicts?: VrConfigDriftConflict[];

  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'VrConfigDeployError';
  }
}

export type VrConfigDriftKind = 'DOMAIN_OVERWRITE' | 'PLATFORM_STALE';

export type VrConfigDriftConflict = {
  kind: VrConfigDriftKind;
  key: string;
  message: string;
};

export const jsonConfigEqual = (a: unknown, b: unknown): boolean => configSemanticEqual(a, b);

export const isConfigValueEmpty = (value: unknown): boolean => {
  if (value == null) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value as object).length === 0;
  return false;
};

const deepClone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** 去掉 CSM 包装字段与平台扩展，再下发 */
export const stripMeta = (obj: unknown): VrConfigJson => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return {};
  }
  const rest = { ...(obj as VrConfigJson) };
  for (const key of META_KEYS) {
    delete rest[key];
  }
  return rest;
};

/** 下发前清洗（与 SRv6 / IPsec deploy 一致） */
export const sanitizeConfig = (config: VrConfigJson): VrConfigJson => {
  if (!config) return config;

  if (config.ipv4_route) {
    if (!Array.isArray(config.ipv4_route) || config.ipv4_route.length === 0) {
      delete config.ipv4_route;
    } else {
      const validRoutes = config.ipv4_route.filter(
        (r: unknown) =>
          r &&
          typeof r === 'object' &&
          typeof (r as { destination?: unknown }).destination === 'string' &&
          String((r as { destination: string }).destination).trim() !== '',
      );

      if (validRoutes.length === 0) {
        delete config.ipv4_route;
      } else {
        config.ipv4_route = validRoutes.map((r: unknown) => {
          const row = r as { destination: string; [key: string]: unknown };
          const dest = row.destination.trim();
          if (dest && !dest.includes('/') && /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/.test(dest)) {
            return { ...row, destination: `${dest}/32` };
          }
          return row;
        });
      }
    }
  }

  if (Array.isArray(config.ipv6_route) && config.ipv6_route.length) {
    config.ipv6_route = config.ipv6_route.map((r: unknown) => sanitizeIpv6RouteItemForDevice(r));
  }

  return config;
};

/** IPsec 条目设备侧格式（布尔 → 字符串等） */
export const normalizeIpsecSliceForDevice = (ipsec: unknown): unknown => {
  if (!Array.isArray(ipsec)) return ipsec;
  return ipsec.map((item: unknown) => {
    if (!item || typeof item !== 'object') return item;
    const row = { ...(item as Record<string, unknown>) };
    if (typeof row.dpd !== 'undefined') delete row.dpd;
    if (typeof row['nat-traversal'] === 'boolean') {
      row['nat-traversal'] = row['nat-traversal'] ? 'true' : 'false';
    }
    if (typeof row['sa-initiate'] === 'boolean') {
      row['sa-initiate'] = row['sa-initiate'] ? 'true' : 'false';
    }
    return row;
  });
};

const vrConfigRepo = () => AppDataSource.getRepository(VRConfig);

export const getVRConfigFromDB = async (uuid: string): Promise<VrConfigJson> => {
  const record = await vrConfigRepo().findOne({ where: { uuid } });
  if (!record) {
    throw new VrConfigDeployError(`平台库中未找到 VR 配置：${uuid}`, 'DB_NOT_FOUND');
  }
  try {
    return JSON.parse(record.config_json) as VrConfigJson;
  } catch {
    throw new VrConfigDeployError(`平台库 VR 配置 JSON 解析失败：${uuid}`, 'DB_PARSE_ERROR');
  }
};

export const saveVRConfigToDB = async (uuid: string, config: VrConfigJson): Promise<void> => {
  await withSqliteWriteLock(vrConfigWriteLockKey(uuid), async () => {
    let record = await vrConfigRepo().findOne({ where: { uuid } });
    const jsonStr = JSON.stringify(config);

    if (record) {
      record.config_json = jsonStr;
      await vrConfigRepo().save(record);
      return;
    }

    record = vrConfigRepo().create({ uuid, config_json: jsonStr });
    await vrConfigRepo().save(record);
  });
};

export const saveDomainSliceToDB = async (
  uuid: string,
  merged: VrConfigJson,
  domain: Exclude<VrConfigDeployDomain, 'vrrp'>,
): Promise<VrConfigJson> => {
  return withSqliteWriteLock(vrConfigWriteLockKey(uuid), async () => {
    let record = await vrConfigRepo().findOne({ where: { uuid } });
    let existingDb: VrConfigJson = {};
    if (record) {
      try {
        const parsed = JSON.parse(record.config_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          existingDb = parsed as VrConfigJson;
        }
      } catch {
        existingDb = {};
      }
    } else {
      record = vrConfigRepo().create({ uuid, config_json: '{}' });
    }
    const nextDb = overlayDomainSlice(existingDb, merged, domain);
    record.config_json = JSON.stringify(nextDb);
    await vrConfigRepo().save(record);
    return nextDb;
  });
};

/** 从 CSMCTL 读取设备当前配置（下发底稿） */
export const getVRConfigFromDevice = async (uuid: string): Promise<VrConfigJson> => {
  const resp = await vrController.getVRConfig(uuid);
  const data =
    resp && typeof resp === 'object' && resp !== null && 'data' in resp
      ? (resp as { data?: unknown }).data
      : resp;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new VrConfigDeployError(
      `无法查询设备现有配置（空响应），已终止下发以避免覆盖：${uuid}`,
      'DEVICE_EMPTY',
    );
  }
  return stripMeta(data);
};

/**
 * 以设备配置为底稿，仅覆盖本域 slice（顶层 + 接口行内字段），保留其它域与未纳管字段。
 */
export const mergeDeviceWithPlatformSlice = (
  deviceConfig: VrConfigJson,
  platformConfig: VrConfigJson,
  domain: VrConfigDeployDomain,
): VrConfigJson => {
  const result = deepClone(deviceConfig);

  if (domain === 'vrrp') {
    throw new VrConfigDeployError(
      'VRRP 域须提供 preMergedConfig（在设备底稿上定点合并 interface/vrrp）',
      'VRRP_PREMERGE_REQUIRED',
    );
  }

  if (domain === 'srv6') {
    for (const [key, value] of Object.entries(platformConfig)) {
      if (META_KEYS.has(key) || SRV6_FOREIGN_TOP_KEYS.has(key)) continue;
      result[key] = deepClone(value);
    }
    // 兜底：意图未带贡献引入型顶层 key（历史路径 / 旧账本）时仍清空设备残留
    for (const { key, empty } of SRV6_CONTRIBUTION_INTRODUCED_TOP_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(platformConfig, key)) {
        result[key] = deepClone(empty);
      }
    }
    preserveDeviceForeignIfaceFieldsOnSrv6Overlay(deviceConfig, result);
    return result;
  }

  for (const key of getDomainDeployTopKeys(domain)) {
    if (!Object.prototype.hasOwnProperty.call(platformConfig, key)) continue;
    let slice = deepClone(platformConfig[key]);
    if (domain === 'ipsec' && key === 'ipsec') {
      slice = normalizeIpsecSliceForDevice(slice);
    }
    result[key] = slice;
  }

  mergeDomainIfaceFieldsOnOverlay(result, platformConfig, domain);
  return result;
};

/** 本次下发将从平台覆盖到设备的顶层 key */
export const getOverlayKeysForDomain = (
  domain: VrConfigDeployDomain,
  platform: VrConfigJson,
): string[] => {
  if (domain === 'srv6') {
    const keys = Object.keys(platform).filter(
      (k) => !META_KEYS.has(k) && !SRV6_FOREIGN_TOP_KEYS.has(k),
    );
    // 贡献引入型 key：意图缺省时仍会清空设备，必须纳入漂移检测，禁止静默 wipe
    for (const { key } of SRV6_CONTRIBUTION_INTRODUCED_TOP_KEYS) {
      if (META_KEYS.has(key) || SRV6_FOREIGN_TOP_KEYS.has(key)) continue;
      if (!keys.includes(key)) keys.push(key);
    }
    return keys;
  }
  if (domain === 'vrrp') {
    return [...getDomainDeployTopKeys('vrrp')];
  }
  return getDomainDeployTopKeys(domain).filter((k) =>
    Object.prototype.hasOwnProperty.call(platform, k),
  );
};

const srv6IntroducedEmpty = (key: string): unknown | undefined => {
  const hit = SRV6_CONTRIBUTION_INTRODUCED_TOP_KEYS.find((item) => item.key === key);
  return hit ? hit.empty : undefined;
};

const normalizeSliceForCompare = (
  domain: VrConfigDeployDomain,
  key: string,
  value: unknown,
): unknown => {
  if (domain === 'ipsec' && key === 'ipsec') {
    return normalizeIpsecSliceForDevice(value);
  }
  if (domain === 'srv6' && isIfaceArrayKey(key)) {
    return omitNonSrv6IfaceFields(value);
  }
  if (domain === 'srv6' && key === 'ipv6_route' && Array.isArray(value)) {
    return value.map((r) => sanitizeIpv6RouteItemForDevice(r));
  }
  return value;
};

/**
 * 对比设备态与平台意图，找出下发时会覆盖设备历史策略的漂移项。
 * PLATFORM_STALE 仅提示平台库滞后（SRv6 下发会保留设备 acl/nat/ipsec）。
 */
export const detectDeployDrift = (
  device: VrConfigJson,
  platform: VrConfigJson,
  domain: VrConfigDeployDomain,
): VrConfigDriftConflict[] => {
  const conflicts: VrConfigDriftConflict[] = [];
  const overlayKeys = getOverlayKeysForDomain(domain, platform);
  const driftPolicy = getDomainDriftPolicy(domain);

  for (const key of overlayKeys) {
    const platformHasKey = Object.prototype.hasOwnProperty.call(platform, key);
    const introducedEmpty = domain === 'srv6' ? srv6IntroducedEmpty(key) : undefined;
    if (!platformHasKey && introducedEmpty === undefined) continue;

    const deviceVal = device[key];
    const platformVal = platformHasKey ? platform[key] : introducedEmpty;
    const deviceNorm = normalizeSliceForCompare(domain, key, deviceVal);
    const platformNorm = normalizeSliceForCompare(domain, key, platformVal);

    if (jsonConfigEqual(deviceNorm, platformNorm)) continue;
    if (isConfigValueEmpty(deviceVal)) continue;

    const diffs = diffConfigSemantic(deviceNorm, platformNorm);
    if (driftPolicy === 'destructive_only' && !hasDestructiveSemanticDiff(diffs)) {
      continue;
    }

    const detail = diffs.length
      ? formatConfigSemanticDiffs(diffs, {
          leftLabel: '设备',
          rightLabel: '平台意图',
          limit: 4,
        })
      : '';
    const head =
      domain === 'srv6'
        ? `设备上的「${key}」与平台意图不一致，下发将覆盖设备侧现网配置`
        : `设备上的「${key}」与平台意图不一致，下发将覆盖设备侧历史策略`;
    conflicts.push({
      kind: 'DOMAIN_OVERWRITE',
      key,
      message: detail ? `${head}：${detail}` : head,
    });
  }

  if (domain !== 'srv6') {
    for (const target of collectDomainIfaceDriftTargets(device, platform, domain)) {
      if (isConfigValueEmpty(target.deviceVal)) continue;
      if (jsonConfigEqual(target.deviceVal, target.platformVal)) continue;

      const diffs = diffConfigSemantic(target.deviceVal, target.platformVal);
      if (driftPolicy === 'destructive_only' && !hasDestructiveSemanticDiff(diffs)) {
        continue;
      }

      const detail = diffs.length
        ? formatConfigSemanticDiffs(diffs, {
            leftLabel: '设备',
            rightLabel: '平台意图',
            limit: 4,
          })
        : '';
      const head = `设备接口「${target.ifaceName}」上的「${target.field}」与平台意图不一致，下发将覆盖设备侧历史策略`;
      conflicts.push({
        kind: 'DOMAIN_OVERWRITE',
        key: `${target.ifaceKey}.${target.field}`,
        message: detail ? `${head}：${detail}` : head,
      });
    }
  }

  return conflicts;
};

export const getBlockingDriftConflicts = (
  conflicts: VrConfigDriftConflict[],
): VrConfigDriftConflict[] => conflicts.filter((c) => c.kind === 'DOMAIN_OVERWRITE');

export const assertNoBlockingDeployDrift = (
  conflicts: VrConfigDriftConflict[],
  options?: { acknowledgeDrift?: boolean },
): void => {
  if (options?.acknowledgeDrift) return;
  const blockers = getBlockingDriftConflicts(conflicts);
  if (blockers.length === 0) return;

  const err = new VrConfigDeployError(
    '检测到设备与平台配置漂移，继续下发将覆盖设备侧历史策略；请确认后携带 acknowledgeDrift 重试',
    'CONFIG_DRIFT',
  );
  err.statusCode = 409;
  err.conflicts = blockers;
  throw err;
};

export const inspectDeployDrift = async (options: {
  vrId: string;
  domain: VrConfigDeployDomain;
  platformConfig?: VrConfigJson;
}): Promise<{
  vrId: string;
  domain: VrConfigDeployDomain;
  conflicts: VrConfigDriftConflict[];
  blocking: boolean;
}> => {
  const device = await getVRConfigFromDevice(options.vrId);
  let platform: VrConfigJson;
  if (options.platformConfig) {
    platform = options.platformConfig;
  } else {
    try {
      const dbConfig = await getVRConfigFromDB(options.vrId);
      platform =
        options.domain === 'srv6' ? dbConfig : pickDomainDeploySlice(dbConfig, options.domain);
    } catch {
      platform = {};
    }
  }
  const conflicts = detectDeployDrift(device, platform, options.domain);
  return {
    vrId: options.vrId,
    domain: options.domain,
    conflicts,
    blocking: getBlockingDriftConflicts(conflicts).length > 0,
  };
};

export const mapDeployErrorToResponse = (
  err: unknown,
): { status: number; body: Record<string, unknown> } => {
  if (err instanceof VrConfigDeployError) {
    return {
      status: err.statusCode ?? 500,
      body: {
        message: err.message,
        code: err.code,
        conflicts: err.conflicts,
      },
    };
  }
  return {
    status: 500,
    body: { message: err instanceof Error ? err.message : String(err) },
  };
};

export const assertCsmUpdateSuccess = (respData: unknown): void => {
  if (!respData || typeof respData !== 'object') return;
  const row = respData as { code?: unknown; msg?: string; message?: string };
  if (typeof row.code === 'undefined') return;
  if (row.code == 0 || row.code == 200) return;
  throw new VrConfigDeployError(
    `设备返回错误：${row.msg || row.message || JSON.stringify(respData)}`,
    'CSM_BIZ_ERROR',
  );
};

export interface PushVRConfigOptions {
  vrId: string;
  domain: VrConfigDeployDomain;
  /** 平台意图；省略时从 SQLite 读取 */
  platformConfig?: VrConfigJson;
  /** 调用方已完成读设备并合并时使用，跳过 slice merge */
  preMergedConfig?: VrConfigJson;
  skipPush?: boolean;
  /** skipPush 或设备不可达时是否回退读平台库 */
  allowDbFallbackOnDeviceError?: boolean;
  /** 为 true 时跳过 DOMAIN_OVERWRITE 漂移拦截（用户已确认覆盖） */
  acknowledgeDrift?: boolean;
  /** 为 true 时不做漂移检测（如 NAT 已在设备态完成 merge） */
  skipDriftCheck?: boolean;
  /**
   * 默认 true：设备接受后回写 config_json。
   * 删除回退须等全部设备成功后由调用方自己写账本，传 false，避免失败路径用设备底稿盖掉公式。
   */
  persistPlatform?: boolean;
}

export interface PushVRConfigResult {
  status: 'success' | 'skipped';
  mergedConfig: VrConfigJson;
  deviceResponse?: unknown;
  driftWarnings?: VrConfigDriftConflict[];
}

const resolveSkipPush = (explicit?: boolean): boolean => {
  if (typeof explicit === 'boolean') return explicit;
  return String(process.env.SKIP_VR_PUSH || '').trim() === '1';
};

const persistAfterPush = async (
  vrId: string,
  merged: VrConfigJson,
  domain: VrConfigDeployDomain,
  preMergedConfig?: VrConfigJson,
  platformConfig?: VrConfigJson | null,
): Promise<void> => {
  if (preMergedConfig || domain === 'vrrp') {
    await saveVRConfigToDB(vrId, merged);
    return;
  }
  if (domain === 'srv6') {
    await saveDomainSliceToDB(vrId, merged, 'srv6');
    return;
  }
  const source = deepClone(platformConfig ?? merged);
  if (domain === 'ipsec' && Object.prototype.hasOwnProperty.call(source, 'ipsec')) {
    source.ipsec = normalizeIpsecSliceForDevice(source.ipsec);
  }
  await saveDomainSliceToDB(vrId, source, domain);
};

/**
 * 统一下发网关：读设备 → 分域 merge → 清洗 → updateVRConfig → 回写平台库。
 */
export const pushVRConfig = async (options: PushVRConfigOptions): Promise<PushVRConfigResult> => {
  const {
    vrId,
    domain,
    platformConfig,
    preMergedConfig,
    allowDbFallbackOnDeviceError,
    acknowledgeDrift,
    skipDriftCheck,
  } = options;
  const persistPlatform = options.persistPlatform !== false;
  const skipPush = resolveSkipPush(options.skipPush);

  let merged: VrConfigJson;
  let driftWarnings: VrConfigDriftConflict[] = [];
  let deviceConfigForDrift: VrConfigJson | null = null;
  let platformForDrift: VrConfigJson | null = null;

  if (preMergedConfig) {
    merged = deepClone(preMergedConfig);
  } else {
    let deviceConfig: VrConfigJson | null = null;
    try {
      deviceConfig = await getVRConfigFromDevice(vrId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (skipPush || allowDbFallbackOnDeviceError) {
        deployLog.warn(`设备配置读取失败，回退平台库：${vrId}`, msg);
        try {
          deviceConfig = await getVRConfigFromDB(vrId);
        } catch {
          deviceConfig = {};
        }
      } else {
        throw new VrConfigDeployError(
          `无法查询设备现有配置，已终止下发以避免覆盖: ${msg}`,
          'DEVICE_READ_FAILED',
        );
      }
    }

    let platform: VrConfigJson;
    if (platformConfig) {
      platform = platformConfig;
    } else {
      const dbConfig = await getVRConfigFromDB(vrId).catch(() => {
        throw new VrConfigDeployError(`缺少平台配置且平台库无记录：${vrId}`, 'PLATFORM_MISSING');
      });
      platform = domain === 'srv6' ? dbConfig : pickDomainDeploySlice(dbConfig, domain);
    }

    deviceConfigForDrift = deviceConfig;
    platformForDrift = platform;
    merged = mergeDeviceWithPlatformSlice(deviceConfig ?? {}, platform, domain);
  }

  if (!skipDriftCheck && !preMergedConfig && deviceConfigForDrift && platformForDrift) {
    const conflicts = detectDeployDrift(deviceConfigForDrift, platformForDrift, domain);
    driftWarnings = conflicts.filter((c) => c.kind === 'PLATFORM_STALE');
    assertNoBlockingDeployDrift(conflicts, { acknowledgeDrift });
  }

  const cleanConfig = sanitizeConfig(stripMeta(deepClone(merged)));

  if (skipPush) {
    if (persistPlatform) {
      await persistAfterPush(vrId, merged, domain, preMergedConfig, platformForDrift);
    }
    return { status: 'skipped', mergedConfig: merged, driftWarnings };
  }

  deployLog.debug(`Pushing VR config (${domain})`, { vrId });
  const updateResp = await vrController.updateVRConfig(vrId, cleanConfig);
  const respData = updateResp.data || {};
  assertCsmUpdateSuccess(respData);

  if (persistPlatform) {
    await persistAfterPush(vrId, merged, domain, preMergedConfig, platformForDrift);
  }
  return {
    status: 'success',
    mergedConfig: merged,
    deviceResponse: respData,
    driftWarnings: driftWarnings.length ? driftWarnings : undefined,
  };
};
