/** Hub / PE 向导 · 每 WAN 口静态路由生成（P2） */

export type WanRouteFormRow = {
  ifName?: string;
  ipv4?: string;
  ipv6?: string;
  ipv4RouteDest?: string;
  /** IPv4 出站静态路由优先级；有目的网段时默认 100，与设备 `ip route … dev … priority` 对齐 */
  ipv4RoutePriority?: number;
  ipv6Dest?: string;
  ipv6Via?: string;
  /** 本 WAN 口是否下发 ipv6 nd proxy（Locator SID） */
  ndProxy?: boolean;
};

const IPV4_CIDR =
  /^(?:(?:[0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])\.){3}(?:[0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])\/([0-9]|[1-2]\d|3[0-2])$/;
const IPV6_CIDR = /^[0-9a-fA-F:]+\/([0-9]|[1-9]\d|1[01]\d|12[0-8])$/;

export const normalizePeWizardIpv4Cidr = (raw: unknown): string | undefined => {
  const t = String(raw ?? '').trim();
  return IPV4_CIDR.test(t) ? t : undefined;
};

export const normalizePeWizardIpv6Cidr = (raw: unknown): string | undefined => {
  const t = String(raw ?? '').trim();
  if (!t || t.includes('.')) return undefined;
  return IPV6_CIDR.test(t) ? t : undefined;
};

export type PeWizardCidrFamily = 'ipv4' | 'ipv6';

/**
 * 接口地址“地址/掩码”校验：返回错误文案，合法或（非必填时）为空返回 undefined。
 * 仅用于必须带掩码的接口地址；Router-ID、SID 前缀不要使用。
 */
export function validatePeWizardInterfaceCidr(
  raw: unknown,
  family: PeWizardCidrFamily,
  opts: { required?: boolean; label?: string } = {},
): string | undefined {
  const label = opts.label || (family === 'ipv4' ? 'IPv4 地址/掩码' : 'IPv6 地址/掩码');
  const t = String(raw ?? '').trim();
  if (!t) return opts.required ? `请输入${label}` : undefined;
  const ok = family === 'ipv4' ? normalizePeWizardIpv4Cidr(t) : normalizePeWizardIpv6Cidr(t);
  if (ok) return undefined;
  if (!t.includes('/')) return `${label}须带掩码，例如 ${family === 'ipv4' ? '200.1.1.2/24' : '2408:3333:1002::1/64'}`;
  return `${label}格式不正确，例如 ${family === 'ipv4' ? '200.1.1.2/24' : '2408:3333:1002::1/64'}`;
}

/** antd Form.Item rules 用：封装 validatePeWizardInterfaceCidr */
export const peWizardCidrRule = (
  family: PeWizardCidrFamily,
  opts: { required?: boolean; label?: string } = {},
) => ({
  validator: (_: unknown, value: unknown) => {
    const msg = validatePeWizardInterfaceCidr(value, family, opts);
    return msg ? Promise.reject(new Error(msg)) : Promise.resolve();
  },
});

export function normalizePeWizardIpv4RoutePriority(raw: unknown, fallback = 100): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.trunc(n) : fallback;
}

export const normWanIfKey = (v: unknown) =>
  String(v ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

/** GigabitEthernet 0/7/0 与 GigabitEthernet0/7/0 视为同一口 */
export function wanIfNamesMatch(a: unknown, b: unknown): boolean {
  const left = normWanIfKey(a);
  const right = normWanIfKey(b);
  if (!left || !right) return false;
  return left === right || left.replace(/\s/g, '') === right.replace(/\s/g, '');
}

const roleText = (v: unknown) => String(v ?? '').trim();

/**
 * 从设备 ipv4_route 回填本 WAN：优先 dest+dev，其次规范化口名，再次仅 dest（设备未带回 `dev`）。
 * allowSingle：仅一条路由时直接展示，避免 Hub 重进因缺 `dev` 空白。
 */
export function pickIpv4RouteForWan(
  routes: unknown[] | undefined,
  wanName: string,
  roleDest?: unknown,
  rolePriority?: unknown,
  allowSingle = false,
): Record<string, unknown> | undefined {
  const list = Array.isArray(routes)
    ? routes.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object' && !Array.isArray(r))
    : [];
  const name = roleText(wanName);
  const dest = roleText(roleDest);
  if (!name && !dest) return undefined;

  const onDev = name ? list.filter((r) => wanIfNamesMatch(r.dev, name)) : [];
  if (dest) {
    const byDestOnDev = onDev.find((r) => roleText(r.destination) === dest);
    if (byDestOnDev) return byDestOnDev;
    const byDest = list.find((r) => roleText(r.destination) === dest);
    if (byDest) return byDest;
  }
  if (onDev.length) return onDev[0];
  if (dest) return undefined;
  if (allowSingle && list.length === 1) return list[0];
  if (rolePriority == null) return undefined;
  const withoutDev = list.filter((r) => !roleText(r.dev));
  if (withoutDev.length === 1) return withoutDev[0];
  return undefined;
}

export function buildWanStaticRoutesFromRows(rows: WanRouteFormRow[]): {
  ipv4_route: Array<{ destination: string; dev: string; priority: number }>;
  ipv6_route: Array<{ destination: string; via?: string }>;
} {
  const ipv4_route: Array<{ destination: string; dev: string; priority: number }> = [];
  const ipv6_route: Array<{ destination: string; via?: string }> = [];

  for (const row of rows) {
    const ifName = String(row?.ifName ?? '').trim();
    if (!ifName) continue;

    const dest4Raw = String(row.ipv4RouteDest ?? '').trim();
    const dest4 = dest4Raw ? normalizePeWizardIpv4Cidr(dest4Raw) : undefined;
    // 公网口 IPv4 静态路由：有目的即下发 `{ destination, dev, priority }`（不要求 via）
    if (dest4) {
      ipv4_route.push({
        destination: dest4,
        dev: ifName,
        priority: normalizePeWizardIpv4RoutePriority(row.ipv4RoutePriority, 100),
      });
    }

    const dest6 = normalizePeWizardIpv6Cidr(row.ipv6Dest);
    if (dest6) {
      const via = String(row.ipv6Via ?? '').trim();
      // 多 WAN 行可能填了同一条 IPv6 路由（IPv6 路由无 dev），去重避免 VR2 重复条目
      const dup = ipv6_route.some((r) => r.destination === dest6 && (r.via || '') === via);
      if (!dup) {
        const route: { destination: string; via?: string } = { destination: dest6 };
        if (via) route.via = via;
        ipv6_route.push(route);
      }
    }
  }

  return { ipv4_route, ipv6_route };
}

/** Hub 向导提交前：WAN/LAN ifName 不可重复 */
export function assertUniqueHubInventoryIfNames(
  hubWanInventory: Array<{ ifName?: string }> | undefined,
  lanConfigs: Array<{ ifName?: string }> | undefined,
): string | null {
  const wanNames = (hubWanInventory ?? [])
    .map((r) => String(r?.ifName ?? '').trim())
    .filter(Boolean);
  const dupWan = wanNames.find((n, i) => wanNames.indexOf(n) !== i);
  if (dupWan) return `Hub WAN 接口名重复：${dupWan}`;

  const lanNames = (lanConfigs ?? [])
    .map((r) => String(r?.ifName ?? '').trim())
    .filter(Boolean);
  const dupLan = lanNames.find((n, i) => lanNames.indexOf(n) !== i);
  if (dupLan) return `Hub LAN 接口名重复：${dupLan}`;

  return null;
}

/** 设备下发契约：ipv6_route 仅 destination + via（剥离 Tower 侧 dev 等扩展字段） */
export function sanitizeIpv6RoutesForDevice<T extends Record<string, unknown>>(cfg: T): T {
  const routes = cfg.ipv6_route;
  if (!Array.isArray(routes) || !routes.length) return cfg;
  return {
    ...cfg,
    ipv6_route: routes.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const row = { ...(item as Record<string, unknown>) };
      delete row.dev;
      return row;
    }),
  } as T;
}

/** 从设备 config 回填 Hub WAN 行静态路由（ipv4 按口名/目的；ipv6 按序与 ipv4/WAN 行对齐） */
export function enrichHubWanRowsFromDeviceRoutes<T extends WanRouteFormRow>(
  rows: T[],
  cfg: { ipv4_route?: unknown; ipv6_route?: unknown },
): T[] {
  const ipv4List = Array.isArray(cfg.ipv4_route) ? cfg.ipv4_route : [];
  const ipv6List = Array.isArray(cfg.ipv6_route) ? cfg.ipv6_route : [];
  const usedV4 = new Set<number>();
  const usedV6 = new Set<number>();

  return rows.map((row, rowIdx) => {
    const ifName = String(row.ifName ?? '').trim();
    if (!ifName) return row;
    const next = { ...row };

    let v4 = pickIpv4RouteForWan(
      ipv4List,
      ifName,
      next.ipv4RouteDest,
      next.ipv4RoutePriority,
      rows.length === 1,
    );
    if (!v4) {
      const idx = ipv4List.findIndex((r, i) => {
        if (usedV4.has(i) || !r || typeof r !== 'object') return false;
        const dev = String((r as Record<string, unknown>).dev ?? '').trim();
        if (dev) return wanIfNamesMatch(dev, ifName);
        return rows.length > 1 && i === rowIdx;
      });
      if (idx >= 0) v4 = ipv4List[idx] as Record<string, unknown>;
    }
    if (v4) {
      const hitIdx = ipv4List.findIndex((r) => r === v4);
      if (hitIdx >= 0) usedV4.add(hitIdx);
    }
    if (v4?.destination && !next.ipv4RouteDest) {
      next.ipv4RouteDest = String(v4.destination);
      if (v4.priority !== undefined && v4.priority !== null && next.ipv4RoutePriority == null) {
        next.ipv4RoutePriority = Number(v4.priority);
      }
    }
    if (
      next.ipv4RoutePriority == null &&
      v4?.priority !== undefined &&
      v4?.priority !== null &&
      String(v4.destination ?? '').trim()
    ) {
      next.ipv4RoutePriority = Number(v4.priority);
    }

    const hasInventoryV6 =
      String(next.ipv6Dest ?? '').trim() || String(next.ipv6Via ?? '').trim();
    if (hasInventoryV6) {
      return next;
    }

    let v6Idx = ipv6List.findIndex((r, i) => {
      if (usedV6.has(i) || !r || typeof r !== 'object') return false;
      const rowObj = r as Record<string, unknown>;
      const dev = String(rowObj.dev ?? '').trim();
      if (dev) return wanIfNamesMatch(dev, ifName);
      return false;
    });
    if (v6Idx < 0 && ipv6List.length === 1 && rows.length === 1) {
      v6Idx = 0;
    }
    if (v6Idx < 0 && rows.length > 1) {
      v6Idx = ipv6List.findIndex((_, i) => !usedV6.has(i));
    }
    if (v6Idx >= 0) {
      usedV6.add(v6Idx);
      const v6 = ipv6List[v6Idx] as Record<string, unknown>;
      if (v6.destination) next.ipv6Dest = String(v6.destination);
      if (v6.via) next.ipv6Via = String(v6.via);
    }

    return next;
  });
}

type DeviceIfaceRow = {
  name?: string;
  ipv4_static?: string;
  ipv6_static?: string;
  ipv6_nd_proxy?: string;
  vrf?: unknown;
};

/** 设备回读：从公网接口列表 + 路由表构建 Hub WAN Mirror 行 */
export function buildHubWanMirrorRowsFromDevice(
  ifaceItems: DeviceIfaceRow[],
  cfg: { ipv4_route?: unknown; ipv6_route?: unknown },
): WanRouteFormRow[] {
  const wanIfaces = ifaceItems.filter((it) => {
    const vrf = it.vrf;
    const hasVrf =
      vrf !== undefined && vrf !== null && String(vrf).trim() !== '' && Number(vrf) > 0;
    return !!String(it.name ?? '').trim() && !hasVrf;
  });
  const rows: WanRouteFormRow[] = wanIfaces.map((it) => ({
    ifName: String(it.name).trim(),
    ipv4: it.ipv4_static,
    ipv6: it.ipv6_static,
    ndProxy: Boolean(String(it.ipv6_nd_proxy || '').trim()),
  }));
  if (!rows.length) return rows;
  return enrichHubWanRowsFromDeviceRoutes(rows, cfg);
}

const wanIfLookupKey = (v: unknown) => normWanIfKey(v).replace(/\s/g, '');

/**
 * 再次进入 HUB_PE 向导：已保存 inventory 行与设备公网口列表对齐，避免编辑区 WAN Tab 少于 Mirror。
 */
export function mergeHubWanFormRowsForWizard(
  savedRows: WanRouteFormRow[] | undefined,
  deviceRows: WanRouteFormRow[] | undefined,
): WanRouteFormRow[] {
  const saved = Array.isArray(savedRows) ? savedRows : [];
  const device = Array.isArray(deviceRows) ? deviceRows : [];
  const savedByIf = new Map<string, WanRouteFormRow>();
  saved.forEach((row) => {
    const key = wanIfLookupKey(row.ifName);
    if (key) savedByIf.set(key, { ...row });
  });

  if (!device.length) {
    return saved.length ? saved : [{}];
  }

  const merged: WanRouteFormRow[] = [];
  const seen = new Set<string>();

  for (const devRow of device) {
    const key = wanIfLookupKey(devRow.ifName);
    if (!key) continue;
    const hit = savedByIf.get(key);
    merged.push({
      ...(hit ?? {}),
      ifName: devRow.ifName ?? hit?.ifName,
      ipv4: hit?.ipv4 ?? devRow.ipv4,
      ipv6: hit?.ipv6 ?? devRow.ipv6,
      ipv4RouteDest: hit?.ipv4RouteDest ?? devRow.ipv4RouteDest,
      ipv4RoutePriority: hit?.ipv4RoutePriority ?? devRow.ipv4RoutePriority,
      ipv6Dest: hit?.ipv6Dest ?? devRow.ipv6Dest,
      ipv6Via: hit?.ipv6Via ?? devRow.ipv6Via,
    });
    seen.add(key);
  }

  saved.forEach((row) => {
    const key = wanIfLookupKey(row.ifName);
    if (key && !seen.has(key)) {
      merged.push(row);
      seen.add(key);
    }
  });

  return merged.length ? merged : [{}];
}

/** HUB_PE 向导编辑区：inventory + 设备公网口合并（与 Mirror 行数对齐） */
export function resolveHubWanRowsForPeWizardForm(
  savedRows: WanRouteFormRow[] | undefined,
  ifaceItems: DeviceIfaceRow[],
  cfg: { ipv4_route?: unknown; ipv6_route?: unknown },
): WanRouteFormRow[] {
  const enrichedSaved = enrichHubWanRowsFromDeviceRoutes(savedRows ?? [], cfg);
  const deviceRows = buildHubWanMirrorRowsFromDevice(ifaceItems, cfg);
  return mergeHubWanFormRowsForWizard(enrichedSaved, deviceRows);
}
