/**
 * VR 配置多业务域切片归属注册表与通用隔离原语（方案 A）。
 *
 * 将非 SRv6 邻域（HA VRRP / ACL / NAT / IPsec）的顶层 key 与接口行内字段集中在唯一注册表中：
 * - 基线冻结（freezeSrv6BaselineJson）与公式合并（merge）自动剥离邻域，不把邻域冻进 SRv6 基线；
 * - SRv6 对账（reconcile / sync）仅比对 SRv6 域；写回共享 config_json 时缝回邻域切片；
 * - 统一下发网关（vrConfigDeploy）在 SRv6 覆盖接口时保留设备全部邻域字段，且下发后仅按本域回写平台库。
 */

export type VrConfigSliceDomain = 'acl' | 'nat' | 'ipsec' | 'srv6' | 'vrrp';

export const VR_CONFIG_DOMAIN_SLICES = {
  vrrp: {
    topKeys: ['vrrp'] as readonly string[],
    ifaceFields: ['vrrp'] as readonly string[],
  },
  acl: {
    topKeys: ['acl'] as readonly string[],
    ifaceFields: ['acl'] as readonly string[],
  },
  nat: {
    topKeys: ['nat', 'nat_address_group'] as readonly string[],
    ifaceFields: ['nat', 'nat_outbound', 'nat_server'] as readonly string[],
  },
  ipsec: {
    topKeys: ['ipsec'] as readonly string[],
    ifaceFields: [] as readonly string[],
  },
} as const;

export const SRV6_FOREIGN_TOP_KEYS = new Set<string>(
  Object.values(VR_CONFIG_DOMAIN_SLICES).flatMap((slice) => [...slice.topKeys]),
);

export const SRV6_FOREIGN_IFACE_FIELDS = new Set<string>(
  Object.values(VR_CONFIG_DOMAIN_SLICES).flatMap((slice) => [...slice.ifaceFields]),
);

/** 接口 ipv6_nd_proxy 由 PE 向导 / SRv6 窄通道控制，仅在对账与漂移比对时忽略，不在基线冻结时剥离 */
export const SRV6_COMPARE_ONLY_IFACE_FIELDS = new Set<string>(['ipv6_nd_proxy']);

const deepClone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

export const isIfaceArrayKey = (key: string): boolean =>
  key === 'interface' ||
  key === 'interfaces' ||
  key.startsWith('interfaces_') ||
  key.startsWith('subinterfaces_');

export const ifaceNameOf = (row: unknown): string => {
  if (!isPlainObject(row)) return '';
  return String(row.name ?? '').trim();
};

export const ifaceNameNormKey = (row: Record<string, unknown>): string =>
  String(row.name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

/** 与 haGroupVrrpMaterialize.ifaceNamesEqual 对齐：折叠接口名空白差异 */
export const ifaceNamesEqualLoose = (a: string, b: string): boolean => {
  const left = a.trim().toLowerCase().replace(/\s+/g, ' ');
  const right = b.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!left || !right) return false;
  if (left === right) return true;
  return left.replace(/\s/g, '') === right.replace(/\s/g, '');
};

export const isNonEmptySliceValue = (value: unknown): boolean => {
  if (value == null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as object).length > 0;
  return true;
};

const stripIfaceFieldsFromRow = (
  row: Record<string, unknown>,
  fields: Set<string>,
): Record<string, unknown> => {
  let changed = false;
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(row, field)) {
      changed = true;
      break;
    }
  }
  if (!changed) return row;
  const out: Record<string, unknown> = { ...row };
  for (const field of fields) {
    delete out[field];
  }
  return out;
};

const mapIfaceRows = (
  config: Record<string, unknown>,
  mapRow: (row: Record<string, unknown>) => Record<string, unknown>,
): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...config };
  for (const key of Object.keys(out)) {
    if (!isIfaceArrayKey(key) || !Array.isArray(out[key])) continue;
    out[key] = (out[key] as unknown[]).map((row) => {
      if (!isPlainObject(row)) return row;
      return mapRow(row);
    });
  }
  return out;
};

/** 剥离非目标域的顶层切片与接口行内字段；不修改入参 */
export const stripForeignDomains = (
  config: unknown,
  ownerDomain: 'srv6',
  opts?: { includeCompareOnlyIfaceFields?: boolean },
): unknown => {
  void ownerDomain;
  if (!isPlainObject(config)) return config;
  const fieldsToStrip = opts?.includeCompareOnlyIfaceFields
    ? new Set<string>([...SRV6_FOREIGN_IFACE_FIELDS, ...SRV6_COMPARE_ONLY_IFACE_FIELDS])
    : SRV6_FOREIGN_IFACE_FIELDS;
  const out = mapIfaceRows(config, (row) => stripIfaceFieldsFromRow(row, fieldsToStrip));
  for (const key of SRV6_FOREIGN_TOP_KEYS) {
    delete out[key];
  }
  return out;
};

/** SRv6 下发漂移比较时剥离接口上的非 SRv6 邻域字段及 ipv6_nd_proxy */
export const omitNonSrv6IfaceFields = (value: unknown): unknown => {
  if (!Array.isArray(value)) return value;
  const fieldsToStrip = new Set<string>([
    ...SRV6_FOREIGN_IFACE_FIELDS,
    ...SRV6_COMPARE_ONLY_IFACE_FIELDS,
  ]);
  return value.map((row) => {
    if (!isPlainObject(row)) return row;
    return stripIfaceFieldsFromRow(row, fieldsToStrip);
  });
};

const findMatchingIfaceRow = (
  index: Map<string, Record<string, unknown>>,
  name: string,
): Record<string, unknown> | undefined => {
  const exact = index.get(name);
  if (exact) return exact;
  for (const [srcName, srcRow] of index) {
    if (ifaceNamesEqualLoose(name, srcName)) return srcRow;
  }
  return undefined;
};

const indexForeignIfaceRows = (
  source: Record<string, unknown>,
): Map<string, Record<string, unknown>> => {
  const index = new Map<string, Record<string, unknown>>();
  for (const key of Object.keys(source)) {
    if (!isIfaceArrayKey(key) || !Array.isArray(source[key])) continue;
    for (const row of source[key] as unknown[]) {
      if (!isPlainObject(row)) continue;
      const name = ifaceNameNormKey(row);
      if (!name) continue;
      const hasForeign = [...SRV6_FOREIGN_IFACE_FIELDS].some((field) =>
        isNonEmptySliceValue(row[field]),
      );
      if (hasForeign) index.set(name, row);
    }
  }
  return index;
};

/**
 * 把 source 上的全部非 SRv6 邻域（顶层 key + 接口行字段）无损缝回 formula。
 * 不修改入参；source 没有某字段时不凭空造空值。
 */
export const stitchForeignDomains = (
  formula: unknown,
  source: unknown,
  ownerDomain: 'srv6',
): Record<string, unknown> => {
  void ownerDomain;
  const base = isPlainObject(formula) ? deepClone(formula) : {};
  const out = stripForeignDomains(base, 'srv6') as Record<string, unknown>;
  if (!isPlainObject(source)) return out;

  for (const key of SRV6_FOREIGN_TOP_KEYS) {
    if (isNonEmptySliceValue(source[key])) {
      out[key] = deepClone(source[key]);
    }
  }

  const srcIfaceIndex = indexForeignIfaceRows(source);
  if (srcIfaceIndex.size === 0) return out;

  for (const key of Object.keys(out)) {
    if (!isIfaceArrayKey(key) || !Array.isArray(out[key])) continue;
    out[key] = (out[key] as unknown[]).map((row) => {
      if (!isPlainObject(row)) return row;
      const name = ifaceNameNormKey(row);
      if (!name) return row;
      const match = findMatchingIfaceRow(srcIfaceIndex, name);
      if (!match) return row;
      let next: Record<string, unknown> = row;
      for (const field of SRV6_FOREIGN_IFACE_FIELDS) {
        if (isNonEmptySliceValue(match[field])) {
          if (next === row) next = { ...row };
          next[field] = deepClone(match[field]);
        }
      }
      return next;
    });
  }

  return out;
};

/**
 * SRv6 下发覆盖整张 interfaces_* 表时，就地保留设备现网上的邻域接口字段（vrrp/acl/nat*）与 ipv6_nd_proxy。
 * 抛弃基线/公式里可能残留的邻域字段，仅采信 deviceConfig；设备无则不下发该字段。
 */
export const preserveDeviceForeignIfaceFieldsOnSrv6Overlay = (
  deviceConfig: Record<string, unknown>,
  merged: Record<string, unknown>,
): void => {
  for (const key of Object.keys(merged)) {
    if (!isIfaceArrayKey(key)) continue;
    const mergedIfaces = merged[key];
    const deviceIfaces = deviceConfig[key];
    if (!Array.isArray(mergedIfaces)) continue;
    const deviceRows = Array.isArray(deviceIfaces)
      ? deviceIfaces.filter((row): row is Record<string, unknown> =>
          Boolean(isPlainObject(row) && ifaceNameOf(row)),
        )
      : [];

    merged[key] = mergedIfaces.map((row) => {
      if (!isPlainObject(row)) return row;
      const next = stripIfaceFieldsFromRow(row, SRV6_FOREIGN_IFACE_FIELDS);
      const copy: Record<string, unknown> = next === row ? { ...row } : next;
      const curName = ifaceNameOf(row);
      const prev = curName
        ? deviceRows.find((d) => ifaceNamesEqualLoose(ifaceNameOf(d), curName))
        : undefined;
      if (prev) {
        for (const field of SRV6_FOREIGN_IFACE_FIELDS) {
          if (isNonEmptySliceValue(prev[field])) {
            copy[field] = deepClone(prev[field]);
          }
        }
        if (
          !isNonEmptySliceValue(copy.ipv6_nd_proxy) &&
          isNonEmptySliceValue(prev.ipv6_nd_proxy)
        ) {
          copy.ipv6_nd_proxy = prev.ipv6_nd_proxy;
        }
      }
      return copy;
    });
  }
};

/**
 * 统一下发后按本域切片回写平台库：保留 existingDb 中的其它域切片，避免设备侧旧邻域倒灌进 vr_config.config_json。
 */
export const overlayDomainSlice = (
  existingDb: Record<string, unknown>,
  nextConfig: Record<string, unknown>,
  domain: Exclude<VrConfigSliceDomain, 'vrrp'>,
): Record<string, unknown> => {
  if (domain === 'srv6') {
    const out = stitchForeignDomains(nextConfig, existingDb, 'srv6');
    if (
      Object.prototype.hasOwnProperty.call(existingDb, '_towerHubInventory') &&
      existingDb._towerHubInventory !== undefined &&
      !Object.prototype.hasOwnProperty.call(out, '_towerHubInventory')
    ) {
      out._towerHubInventory = deepClone(existingDb._towerHubInventory);
    }
    return out;
  }

  const out = deepClone(existingDb);
  if (domain === 'nat') {
    if (Object.prototype.hasOwnProperty.call(nextConfig, 'nat_address_group')) {
      out.nat_address_group = deepClone(nextConfig.nat_address_group);
    }
    return out;
  }

  if (Object.prototype.hasOwnProperty.call(nextConfig, domain)) {
    out[domain] = deepClone(nextConfig[domain]);
  }
  return out;
};

/**
 * 冻结进 srv6BaselineJson 前去掉所有非 SRv6 邻域（VRRP/ACL/NAT/IPsec），保留 ipv6_nd_proxy。
 * 解析失败或非对象时原样返回。
 */
export const freezeSrv6BaselineJson = (raw: string): string => {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainObject(parsed)) return raw;
    return JSON.stringify(stripForeignDomains(parsed, 'srv6'));
  } catch {
    return raw;
  }
};
