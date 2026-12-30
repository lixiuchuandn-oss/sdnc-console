import { parseIpv6ToHextets } from '../srv6/srv6SidPrefix';

/** Hub / PE 向导 · 每 WAN 口静态路由生成（P2） */

export type Ipv6StaticRouteRow = {
  destination: string;
  via?: string;
  dev?: string;
};

/**
 * 判断 via 是否为纯链路本地 IPv6 主机地址（fe80::/10，RFC 4291）。
 * 拒绝空值、带 /mask、nexthop-vrf 等非纯主机地址。
 */
export function isLinkLocalIpv6Host(raw: unknown): boolean {
  const t = String(raw ?? '').trim();
  if (!t || t.includes('/') || /^nexthop-vrf/i.test(t)) return false;
  const hextets = parseIpv6ToHextets(t);
  if (!hextets) return false;
  return (hextets[0]! & 0xffc0) === 0xfe80;
}

/**
 * 构造单条 WAN IPv6 静态路由：
 * - via 为链路本地地址（fe80::/10）且 ifName 非空时携带出接口 dev；
 * - 其它场景（全局单播 IPv6、无 via）不带 dev，与历史下发行为一致。
 */
export function buildIpv6StaticRouteForWan(
  destination: string,
  via?: string,
  ifName?: string,
): Ipv6StaticRouteRow {
  const route: Ipv6StaticRouteRow = { destination };
  const viaTrimmed = String(via ?? '').trim();
  const ifTrimmed = String(ifName ?? '').trim();
  if (viaTrimmed) {
    route.via = viaTrimmed;
    if (isLinkLocalIpv6Host(viaTrimmed) && ifTrimmed) {
      route.dev = ifTrimmed;
    }
  }
  return route;
}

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

const IPV4_HOST_RE =
  /^(?:(?:[0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])\.){3}(?:[0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])$/;
const IPV4_CIDR =
  /^(?:(?:[0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])\.){3}(?:[0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])\/([0-9]|[1-2]\d|3[0-2])$/;
const PREFIX_LEN_RE = /^(?:0|[1-9]\d*)$/;

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  if (!IPV4_HOST_RE.test(ip)) return null;
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [parts[0], parts[1], parts[2], parts[3]];
}

function ipv4OctetsToUint32([a, b, c, d]: readonly [number, number, number, number]): number {
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
}

function ipv6HostBitsAllZero(hextets: readonly number[], plen: number): boolean {
  for (let bit = plen; bit < 128; bit += 1) {
    const wordIdx = bit >> 4;
    const bitInWord = 15 - (bit & 15);
    if ((((hextets[wordIdx] ?? 0) >> bitInWord) & 1) !== 0) {
      return false;
    }
  }
  return true;
}

function splitCidr(t: string): { ipPart: string; plen: number } | null {
  const parts = t.split('/');
  if (parts.length !== 2) return null;
  const [ipPart, plenPart] = parts;
  if (!ipPart || !PREFIX_LEN_RE.test(plenPart)) return null;
  const plen = Number(plenPart);
  if (!Number.isInteger(plen)) return null;
  return { ipPart, plen };
}

export const normalizePeWizardIpv4Cidr = (raw: unknown): string | undefined => {
  const t = String(raw ?? '').trim();
  return IPV4_CIDR.test(t) ? t : undefined;
};

export const normalizePeWizardIpv6Cidr = (raw: unknown): string | undefined => {
  const t = String(raw ?? '').trim();
  if (!t || t.includes('.')) return undefined;
  const split = splitCidr(t);
  if (!split || split.plen < 0 || split.plen > 128) return undefined;
  return parseIpv6ToHextets(split.ipPart) ? t : undefined;
};

export type PeWizardCidrFamily = 'ipv4' | 'ipv6';

/**
 * 接口地址“地址/掩码”校验：返回错误文案，合法或（非必填时）为空返回 undefined。
 * 仅用于必须带掩码的接口地址；Router-ID、SID 前缀、静态路由目的网段不要使用。
 */
export function validatePeWizardInterfaceCidr(
  raw: unknown,
  family: PeWizardCidrFamily,
  opts: { required?: boolean; label?: string } = {},
): string | undefined {
  const label = opts.label || (family === 'ipv4' ? 'IPv4 地址/掩码' : 'IPv6 地址/掩码');
  const t = String(raw ?? '').trim();
  if (!t) return opts.required ? `请输入${label}` : undefined;
  const example = family === 'ipv4' ? '200.1.1.2/24' : '2408:3333:1002::1/64';
  if (!t.includes('/')) return `${label}须带掩码，例如 ${example}`;

  if (family === 'ipv4') {
    const split = splitCidr(t);
    const octets = split ? parseIpv4Octets(split.ipPart) : null;
    if (!split || !octets || split.plen < 0 || split.plen > 32) {
      return `${label}格式不正确，例如 ${example}`;
    }
    const { plen } = split;
    if (plen === 0) return `${label}掩码长度须为 1~32，不能为 /0`;
    const [a] = octets;
    if (a === 0) return `${label}不能使用 0.0.0.0/8 未指定网段地址`;
    if (a === 127) return `${label}不能使用 127.0.0.0/8 环回地址`;
    if (a >= 224) return `${label}不能使用组播或保留地址（224.0.0.0 及以上）`;
    if (plen >= 1 && plen <= 30) {
      const mask = (0xffffffff << (32 - plen)) >>> 0;
      const ipInt = ipv4OctetsToUint32(octets);
      const network = (ipInt & mask) >>> 0;
      const broadcast = (network | (~mask >>> 0)) >>> 0;
      if (ipInt === network) {
        return `${label}不能使用网段网络地址，请填写具体主机地址，例如 ${example}`;
      }
      if (ipInt === broadcast) {
        return `${label}不能使用网段广播地址，请填写具体主机地址，例如 ${example}`;
      }
    }
    return undefined;
  }

  if (t.includes('.')) return `${label}格式不正确，例如 ${example}`;
  const split = splitCidr(t);
  const hextets = split ? parseIpv6ToHextets(split.ipPart) : null;
  if (!split || !hextets || split.plen < 0 || split.plen > 128) {
    return `${label}格式不正确，例如 ${example}`;
  }
  const { plen } = split;
  if (plen === 0) return `${label}掩码长度须为 1~128，不能为 /0`;
  if (hextets.every((h) => h === 0)) return `${label}不能使用未指定地址 ::`;
  if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) {
    return `${label}不能使用环回地址 ::1`;
  }
  if ((hextets[0] & 0xff00) === 0xff00) return `${label}不能使用组播地址（ff00::/8）`;
  if ((hextets[0] & 0xffc0) === 0xfe80) return `${label}不能使用链路本地地址（fe80::/10）`;
  if (plen >= 1 && plen <= 126 && ipv6HostBitsAllZero(hextets, plen)) {
    return `${label}不能使用网段前缀地址（主机位全为 0），请填写具体主机地址，例如 ${example}`;
  }
  return undefined;
}

/** antd Form.Item rules 用：封装 validatePeWizardInterfaceCidr */
export const peWizardCidrRule = (
  family: PeWizardCidrFamily,
  opts: { required?: boolean; label?: string } = {},
) => ({
  ...(opts.required ? { required: true } : {}),
  validator: (_: unknown, value: unknown) => {
    const msg = validatePeWizardInterfaceCidr(value, family, opts);
    return msg ? Promise.reject(new Error(msg)) : Promise.resolve();
  },
});

/**
 * 静态路由目的网段“网段/掩码”校验：允许默认路由（0.0.0.0/0、::/0）与网络前缀（如 60.1.1.0/24、2408:3333:1002::/64）。
 */
export function validatePeWizardRouteCidr(
  raw: unknown,
  family: PeWizardCidrFamily,
  opts: { required?: boolean; label?: string } = {},
): string | undefined {
  const label = opts.label || (family === 'ipv4' ? 'IPv4 目的网段' : 'IPv6 目的网段');
  const t = String(raw ?? '').trim();
  if (!t) return opts.required ? `请输入${label}` : undefined;
  const example = family === 'ipv4' ? '0.0.0.0/0 或 60.1.1.0/24' : '::/0 或 2408:3333:1002::/64';
  if (!t.includes('/')) return `${label}须带掩码，例如 ${example}`;
  const ok = family === 'ipv4' ? normalizePeWizardIpv4Cidr(t) : normalizePeWizardIpv6Cidr(t);
  return ok ? undefined : `${label}格式不正确，例如 ${example}`;
}

/** antd Form.Item rules 用：封装 validatePeWizardRouteCidr */
export const peWizardRouteCidrRule = (
  family: PeWizardCidrFamily,
  opts: { required?: boolean; label?: string } = {},
) => ({
  ...(opts.required ? { required: true } : {}),
  validator: (_: unknown, value: unknown) => {
    const msg = validatePeWizardRouteCidr(value, family, opts);
    return msg ? Promise.reject(new Error(msg)) : Promise.resolve();
  },
});

/**
 * 纯主机/网关/Router-ID IP 校验（不带掩码 /xx）。
 */
export function validatePeWizardHostIp(
  raw: unknown,
  family: PeWizardCidrFamily,
  opts: { required?: boolean; label?: string; kind?: 'gateway' | 'routerId' } = {},
): string | undefined {
  const label = opts.label || (family === 'ipv4' ? 'IPv4 地址' : 'IPv6 地址');
  const t = String(raw ?? '').trim();
  if (!t) return opts.required ? `请输入${label}` : undefined;
  const example = family === 'ipv4' ? '200.1.1.2' : '2500::1';
  if (t.includes('/')) return `${label}不应包含掩码 /xx，例如 ${example}`;

  if (family === 'ipv4') {
    const octets = parseIpv4Octets(t);
    if (!octets) return `${label}格式不正确，例如 ${example}`;
    if (opts.kind === 'routerId') {
      if (t === '0.0.0.0' || t === '255.255.255.255') {
        return `${label}不能为 0.0.0.0 或 255.255.255.255`;
      }
      return undefined;
    }
    const [a] = octets;
    if (a === 0 || a === 127 || a >= 224) {
      return `${label}须为有效的单播 IPv4 地址`;
    }
    return undefined;
  }

  if (t.includes('.')) return `${label}格式不正确，例如 ${example}`;
  const hextets = parseIpv6ToHextets(t);
  if (!hextets) return `${label}格式不正确，例如 ${example}`;
  if (hextets.every((h) => h === 0)) return `${label}不能使用未指定地址 ::`;
  if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) {
    return `${label}不能使用环回地址 ::1`;
  }
  if ((hextets[0] & 0xff00) === 0xff00) return `${label}不能使用组播地址（ff00::/8）`;
  return undefined;
}

/** antd Form.Item rules 用：封装 validatePeWizardHostIp */
export const peWizardHostIpRule = (
  family: PeWizardCidrFamily,
  opts: { required?: boolean; label?: string; kind?: 'gateway' | 'routerId' } = {},
) => ({
  ...(opts.required ? { required: true } : {}),
  validator: (_: unknown, value: unknown) => {
    const msg = validatePeWizardHostIp(value, family, opts);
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
  ipv6_route: Ipv6StaticRouteRow[];
} {
  const ipv4_route: Array<{ destination: string; dev: string; priority: number }> = [];
  const ipv6_route: Ipv6StaticRouteRow[] = [];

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
      const route = buildIpv6StaticRouteForWan(dest6, row.ipv6Via, ifName);
      // 多 WAN 行：全局网关无 dev 时按 dest+via 去重；链路本地网关按 dest+via+dev 去重避免跨口误合并
      const dup = ipv6_route.some(
        (r) =>
          r.destination === route.destination &&
          (r.via || '') === (route.via || '') &&
          (r.dev || '') === (route.dev || ''),
      );
      if (!dup) {
        ipv6_route.push(route);
      }
    }
  }

  return { ipv4_route, ipv6_route };
}

/** PE 向导（Hub 与 Spoke）：校验 WAN 重复、LAN 重复及 WAN∩LAN 互斥（忽略空白与大小写差异） */
export function assertUniquePeWizardIfNames(params: {
  isHubPe: boolean;
  wanDev?: string;
  hubWanInventory?: Array<{ ifName?: string }>;
  lanConfigs?: Array<{ ifName?: string }>;
  scope?: 'wan' | 'all';
}): string | null {
  const scope = params.scope ?? 'all';
  const wanNames = params.isHubPe
    ? (params.hubWanInventory ?? []).map((r) => String(r?.ifName ?? '').trim()).filter(Boolean)
    : [String(params.wanDev ?? '').trim()].filter(Boolean);

  for (let i = 0; i < wanNames.length; i += 1) {
    const name = wanNames[i]!;
    if (wanNames.slice(0, i).some((prev) => wanIfNamesMatch(prev, name))) {
      return params.isHubPe ? `Hub WAN 接口名重复：${name}` : `WAN 接口名重复：${name}`;
    }
  }

  if (scope === 'wan') return null;

  const lanNames = (params.lanConfigs ?? [])
    .map((r) => String(r?.ifName ?? '').trim())
    .filter(Boolean);
  for (let i = 0; i < lanNames.length; i += 1) {
    const name = lanNames[i]!;
    if (lanNames.slice(0, i).some((prev) => wanIfNamesMatch(prev, name))) {
      return params.isHubPe ? `Hub LAN 接口名重复：${name}` : `LAN 接口名重复：${name}`;
    }
    if (wanNames.some((w) => wanIfNamesMatch(w, name))) {
      return `WAN 与 LAN 不能共用同一接口：${name}`;
    }
  }

  return null;
}

/** Hub 向导提交前：WAN/LAN ifName 不可重复且不得交叠 */
export function assertUniqueHubInventoryIfNames(
  hubWanInventory: Array<{ ifName?: string }> | undefined,
  lanConfigs: Array<{ ifName?: string }> | undefined,
): string | null {
  return assertUniquePeWizardIfNames({
    isHubPe: true,
    hubWanInventory,
    lanConfigs,
    scope: 'all',
  });
}

/** 设备下发契约：链路本地 fe80:: 保留 dev；全局/其它场景仅保留 destination + via */
export function sanitizeIpv6RoutesForDevice<T extends Record<string, unknown>>(cfg: T): T {
  const routes = cfg.ipv6_route;
  if (!Array.isArray(routes) || !routes.length) return cfg;
  return {
    ...cfg,
    ipv6_route: routes.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const row = { ...(item as Record<string, unknown>) };
      const trimmedDev = String(row.dev ?? '').trim();
      if (isLinkLocalIpv6Host(row.via) && trimmedDev) {
        row.dev = trimmedDev;
      } else {
        delete row.dev;
      }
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
      v6Idx = ipv6List.findIndex((r, i) => {
        if (usedV6.has(i) || !r || typeof r !== 'object') return false;
        return !String((r as Record<string, unknown>).dev ?? '').trim();
      });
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
