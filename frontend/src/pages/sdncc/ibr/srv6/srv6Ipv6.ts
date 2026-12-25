/**
 * SRv6 对端 SID 静态路由 destination：按 /64 网段截断（非完整 SID 主机位 + /64）。
 * §14.14.1：SID/64 via 择优（本端 WAN IPv6 网关 → 对端 PE 公网 IPv6 直连）。
 */

export type Sid64NextHop = {
  via: string;
  dev?: string;
};

/** 判断是否为纯链路本地 IPv6 主机地址（fe80::/10，RFC 4291）。 */
export function isLinkLocalIpv6Address(raw?: string): boolean {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('.') || /^nexthop-vrf/i.test(trimmed)) {
    return false;
  }
  const halves = trimmed.split('::');
  if (halves.length > 2) return false;
  for (const h of halves) {
    if (!h) continue;
    for (const g of h.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return false;
    }
  }
  const groups = expandIpv6Hextets(trimmed);
  if (!groups) return false;
  return (groups[0]! & 0xffc0) === 0xfe80;
}

const trimIpv6Host = (raw?: string): string | undefined => {
  const s = String(raw ?? '').trim();
  if (!s) return undefined;
  const host = s.split('/')[0]?.trim();
  if (!host || host.toLowerCase().startsWith('fe80:')) return undefined;
  return host;
};

/** 静态路由网关主机地址提取：允许链路本地（fe80::/10）及全局单播 IPv6 */
const trimIpv6GatewayHost = (raw?: string): string | undefined => {
  const s = String(raw ?? '').trim();
  if (!s || /^nexthop-vrf/i.test(s)) return undefined;
  const host = s.split('/')[0]?.trim();
  if (!host || !host.includes(':')) return undefined;
  return host;
};

/** 从 PE 配置取公网口（第一个接口）IPv6 主机地址 */
function extractPePublicIpv6(cfg: unknown): string | undefined {
  if (!cfg || typeof cfg !== 'object') return undefined;
  const c = cfg as Record<string, unknown>;
  for (const k of Object.keys(c)) {
    if (!k.startsWith('interfaces_') && !k.startsWith('subinterfaces_')) continue;
    const arr = c[k];
    if (!Array.isArray(arr) || !arr[0]) continue;
    const ip = trimIpv6Host(
      (arr[0] as Record<string, unknown>)?.ipv6_static as string | undefined ||
        ((arr[0] as Record<string, unknown>)?.ipv6 as string | undefined),
    );
    if (ip) return ip;
  }
  return trimIpv6Host(c.ipv6_static as string | undefined || (c.ipv6 as string | undefined));
}

const pickPublicIpv6RouteVia = (row: Record<string, unknown>): string | undefined => {
  const vrf = row.vrf;
  if (vrf !== undefined && vrf !== null && vrf !== '' && Number(vrf) !== 0) return undefined;
  return trimIpv6GatewayHost(String(row.via ?? ''));
};

const extractPrimaryPublicIfName = (cfg: Record<string, unknown>): string | undefined => {
  const pe = cfg.pe && typeof cfg.pe === 'object' ? (cfg.pe as Record<string, unknown>) : undefined;
  const pub =
    pe?.publicConfig && typeof pe.publicConfig === 'object'
      ? (pe.publicConfig as Record<string, unknown>)
      : undefined;
  const metaWan = String(pub?.wanName ?? pub?.wanDev ?? '').trim();
  if (metaWan) return metaWan;
  const bucketOrder = [
    'interfaces_GigabitEthernet',
    ...Object.keys(cfg).filter(
      (k) =>
        k !== 'interfaces_GigabitEthernet' &&
        (k.startsWith('interfaces_') || k.startsWith('subinterfaces_')),
    ),
  ];
  for (const key of bucketOrder) {
    const arr = cfg[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const vrf = row.vrf;
      const hasVrf = vrf !== undefined && vrf !== null && String(vrf).trim() !== '' && Number(vrf) !== 0;
      const name = String(row.name ?? '').trim();
      if (!hasVrf && name) return name;
    }
  }
  return undefined;
};

const buildGatewayTarget = (
  cfg: Record<string, unknown>,
  via: string,
  explicitDev?: string,
): Sid64NextHop => {
  if (!isLinkLocalIpv6Address(via)) return { via };
  const dev = String(explicitDev ?? '').trim() || extractPrimaryPublicIfName(cfg);
  return dev ? { via, dev } : { via };
};

const listPublicIpv6Routes = (cfg: Record<string, unknown>): Record<string, unknown>[] => {
  const routes = cfg.ipv6_route;
  if (!Array.isArray(routes)) return [];
  return routes.filter(
    (item) => item && typeof item === 'object' && !!pickPublicIpv6RouteVia(item as Record<string, unknown>),
  ) as Record<string, unknown>[];
};

/** Hub 多 WAN：inventory 顺序或 ipv4_route.dev 对齐的 WAN 序号 */
const hubWanOrdinalIndex = (cfg: Record<string, unknown>, wanIf: string): number => {
  const inv = cfg._towerHubInventory as { wan?: Array<{ ifName?: string }> } | undefined;
  const invWan = inv?.wan;
  if (Array.isArray(invWan)) {
    const idx = invWan.findIndex((w) => String(w.ifName ?? '').trim() === wanIf);
    if (idx >= 0) return idx;
  }
  const v4 = cfg.ipv4_route;
  if (Array.isArray(v4)) {
    const idx = v4.findIndex(
      (r) => r && typeof r === 'object' && String((r as Record<string, unknown>).dev ?? '').trim() === wanIf,
    );
    if (idx >= 0) return idx;
  }
  return -1;
};

/**
 * 本端基线中公网 IPv6 静态路由下一跳目标（含 fe80:: 时解析对应出接口 dev）。
 * Hub 多 WAN：优先 inventory.ipv6Via → 与 WAN 同序的 ipv6_route → dev 匹配 → 首条公网路由。
 */
export function extractWanIpv6GatewayTarget(cfg: unknown, wanIf?: string): Sid64NextHop | undefined {
  if (!cfg || typeof cfg !== 'object') return undefined;
  const c = cfg as Record<string, unknown>;
  const wanIfNorm = String(wanIf ?? '').trim();

  if (wanIfNorm) {
    const inv = c._towerHubInventory as
      | { wan?: Array<{ ifName?: string; ipv6Via?: string; ipv6Dest?: string }> }
      | undefined;
    const invHit = inv?.wan?.find((w) => String(w.ifName ?? '').trim() === wanIfNorm);
    const invVia = trimIpv6GatewayHost(invHit?.ipv6Via);
    if (invVia) return buildGatewayTarget(c, invVia, wanIfNorm);

    const routes = c.ipv6_route;
    if (Array.isArray(routes)) {
      for (const item of routes) {
        if (!item || typeof item !== 'object') continue;
        const row = item as Record<string, unknown>;
        if (String(row.dev ?? '').trim() !== wanIfNorm) continue;
        const via = pickPublicIpv6RouteVia(row);
        if (via) return buildGatewayTarget(c, via, wanIfNorm);
      }
    }

    const invDest = String(invHit?.ipv6Dest ?? '').trim();
    if (invDest && Array.isArray(routes)) {
      for (const item of routes) {
        if (!item || typeof item !== 'object') continue;
        const row = item as Record<string, unknown>;
        if (String(row.destination ?? '').trim() !== invDest) continue;
        const via = pickPublicIpv6RouteVia(row);
        if (via) return buildGatewayTarget(c, via, String(row.dev ?? '').trim() || wanIfNorm);
      }
    }

    const ordinal = hubWanOrdinalIndex(c, wanIfNorm);
    const publicRoutes = listPublicIpv6Routes(c);
    if (ordinal >= 0 && publicRoutes[ordinal]) {
      const via = pickPublicIpv6RouteVia(publicRoutes[ordinal]);
      if (via) {
        return buildGatewayTarget(
          c,
          via,
          String(publicRoutes[ordinal].dev ?? '').trim() || wanIfNorm,
        );
      }
    }
  }

  const publicRoutes = listPublicIpv6Routes(c);
  const ordered = [
    ...publicRoutes.filter((r) => String(r.destination ?? '').trim() === '::/0'),
    ...publicRoutes.filter((r) => String(r.destination ?? '').trim() !== '::/0'),
  ];
  for (const row of ordered) {
    const via = pickPublicIpv6RouteVia(row);
    if (via) return buildGatewayTarget(c, via, String(row.dev ?? '').trim() || wanIfNorm || undefined);
  }
  return undefined;
}

/**
 * 本端基线中公网 IPv6 静态路由的 via（IPv6 网关）。
 * 仅认无 vrf 且 via 为有效 IPv6（非 nexthop-vrf）。
 */
export function extractWanIpv6Gateway(cfg: unknown, wanIf?: string): string | undefined {
  return extractWanIpv6GatewayTarget(cfg, wanIf)?.via;
}

/** SID/64 路由下一跳目标：本端已配 IPv6 网关则用网关（fe80:: 时带 dev），否则对端 PE 公网 IPv6（直连） */
export function resolveSid64NextHop(
  selfCfg: unknown,
  peerCfg: unknown,
  wanIf?: string,
): Sid64NextHop | undefined {
  const gateway = extractWanIpv6GatewayTarget(selfCfg, wanIf);
  if (gateway) return gateway;
  const peerIp = extractPePublicIpv6(peerCfg);
  return peerIp ? { via: peerIp } : undefined;
}

/** SID/64 路由 via：本端已配 IPv6 网关则用网关，否则对端 PE 公网 IPv6（直连） */
export function resolveSid64Via(selfCfg: unknown, peerCfg: unknown, wanIf?: string): string | undefined {
  return resolveSid64NextHop(selfCfg, peerCfg, wanIf)?.via;
}

/** 展开为 8 个 hextet 数值，便于按前缀位比较 */
export function expandIpv6Hextets(addr: string): number[] | null {
  const clean = String(addr || '')
    .replace(/\/\d+$/, '')
    .trim()
    .toLowerCase();
  if (!clean || !clean.includes(':')) return null;
  const halves = clean.split('::');
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':').filter((g) => g.length > 0) : [];
    const right = halves[1] ? halves[1].split(':').filter((g) => g.length > 0) : [];
    const fillLen = Math.max(0, 8 - left.length - right.length);
    groups = [...left, ...Array(fillLen).fill('0'), ...right];
  } else {
    groups = clean.split(':').filter((g) => g.length > 0);
    while (groups.length < 8) groups.push('0');
  }
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => parseInt(g, 16));
  if (nums.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

/** host 是否落在 cidr（如 2200::/64）内 */
export function isIpv6HostInCidr(host: string, cidr: string): boolean {
  const raw = String(cidr || '').trim();
  const slash = raw.lastIndexOf('/');
  if (slash <= 0) return false;
  const net = raw.slice(0, slash).trim();
  const plen = Number(raw.slice(slash + 1));
  if (!net || !Number.isFinite(plen) || plen < 0 || plen > 128) return false;
  const hostGroups = expandIpv6Hextets(host);
  const netGroups = expandIpv6Hextets(net);
  if (!hostGroups || !netGroups) return false;
  let bitsLeft = Math.trunc(plen);
  for (let i = 0; i < 8 && bitsLeft > 0; i++) {
    const take = Math.min(16, bitsLeft);
    const shift = 16 - take;
    const mask = take === 16 ? 0xffff : (0xffff << shift) & 0xffff;
    if ((hostGroups[i]! & mask) !== (netGroups[i]! & mask)) return false;
    bitsLeft -= take;
  }
  return true;
}

/** 跨网段缺公网网关时的通用说明（可再经 formatSid64CrossSubnetBlockMessage 补对端名） */
export const SID64_VIA_IN_DEST_MESSAGE =
  '与对端设备跨网段互联，因缺少网关信息无法建立到对端的路由，这是隧道通信的前提。请先在该 PE 角色向导「静态路由（WAN）」填写公网 IPv6 网关。';

export const SID64_SKIP_ONLINK_MESSAGE =
  '本端与对端公网在同一网段，无需再单独配置到对端的静态路由。';

export type Sid64RouteDecision = 'inject' | 'skip_onlink' | 'invalid';

/** 例如 peerLabel=`PE-B` →「与 PE-B 设备跨网段互联…」 */
export function formatSid64CrossSubnetBlockMessage(peerLabel?: string): string {
  const peer = String(peerLabel ?? '').trim();
  if (!peer) return SID64_VIA_IN_DEST_MESSAGE;
  return SID64_VIA_IN_DEST_MESSAGE.replace('与对端设备', `与 ${peer} 设备`);
}

/**
 * SID 前缀静态路由下一跳：via 不得落在 destination 网段内。
 * @returns 错误文案；合法则 undefined
 */
export function validateSid64NextHop(destination?: string, via?: string): string | undefined {
  const dest = String(destination ?? '').trim();
  const hop = String(via ?? '').trim();
  if (!dest || !hop) return undefined;
  if (/^nexthop-vrf/i.test(hop)) return undefined;
  if (!hop.includes(':') || !dest.includes(':')) return undefined;
  if (isIpv6HostInCidr(hop, dest)) return SID64_VIA_IN_DEST_MESSAGE;
  return undefined;
}

/**
 * 直连同网段：本端 WAN 也在对端 SID 前缀内 → 省略 SID 静态路由（connected 已覆盖）。
 * 跨网段且 via 落在 SID 前缀内 → 仍拦截（缺 WAN 网关）。
 */
export function decideSid64Route(
  destination?: string,
  via?: string,
  localWanIpv6?: string,
): { decision: Sid64RouteDecision; message?: string } {
  const invalid = validateSid64NextHop(destination, via);
  if (!invalid) return { decision: 'inject' };
  const dest = String(destination ?? '').trim();
  const local = String(localWanIpv6 ?? '')
    .trim()
    .split('/')[0];
  if (local && dest && isIpv6HostInCidr(local, dest)) {
    return { decision: 'skip_onlink', message: SID64_SKIP_ONLINK_MESSAGE };
  }
  return { decision: 'invalid', message: SID64_VIA_IN_DEST_MESSAGE };
}

export function assertValidSid64NextHop(
  destination?: string,
  via?: string,
  localWanIpv6?: string,
): Sid64RouteDecision {
  const decided = decideSid64Route(destination, via, localWanIpv6);
  if (decided.decision === 'invalid') {
    throw new Error(decided.message || SID64_VIA_IN_DEST_MESSAGE);
  }
  return decided.decision;
}

/** PE-A / PE-B 同类说明去重：原因完全相同时 PE-B 只标「同 PE-A」。 */
export function formatPairedEndpointNotes(peA?: string, peB?: string): string | undefined {
  if (!peA && !peB) return undefined;
  if (peA && peB) {
    if (peA === peB) return `PE-A：${peA}\nPE-B：同 PE-A`;
    return `PE-A：${peA}\nPE-B：${peB}`;
  }
  if (peA) return `PE-A：${peA}`;
  return `PE-B：${peB}`;
}

/** 将 IPv6 主机地址按 prefixLen 掩码为网段地址（不含 /prefix 后缀） */
export function maskToIpv6Network(addr: string, prefixLen: number): string {
  try {
    const clean = String(addr || '')
      .replace(/\/\d+$/, '')
      .trim();
    if (!clean) return '';

    const halves = clean.split('::');
    let groups: string[];
    if (halves.length === 2) {
      const left = halves[0] ? halves[0].split(':').filter((g) => g.length > 0) : [];
      const right = halves[1] ? halves[1].split(':').filter((g) => g.length > 0) : [];
      const fillLen = Math.max(0, 8 - left.length - right.length);
      groups = [...left, ...Array(fillLen).fill('0'), ...right];
    } else {
      groups = clean.split(':').filter((g) => g.length > 0);
      while (groups.length < 8) groups.push('0');
    }

    if (groups.length !== 8) return clean;

    if (prefixLen < 0 || prefixLen > 128) return clean;

    const fullGroups = Math.floor(prefixLen / 16);
    const partialBits = prefixLen % 16;
    for (let i = 0; i < 8; i++) {
      if (i < fullGroups) continue;
      if (i === fullGroups && partialBits > 0) {
        const val = parseInt(groups[i], 16) || 0;
        const keepMask = (0xffff << (16 - partialBits)) & 0xffff;
        groups[i] = (val & keepMask).toString(16);
      } else {
        groups[i] = '0';
      }
    }

    let bestStart = -1;
    let bestLen = 0;
    let curStart = -1;
    let curLen = 0;
    for (let i = 0; i < 8; i++) {
      if (groups[i] === '0') {
        if (curStart < 0) curStart = i;
        curLen = i - curStart + 1;
        if (curLen > bestLen) {
          bestStart = curStart;
          bestLen = curLen;
        }
      } else {
        curStart = -1;
      }
    }
    if (bestLen >= 2) {
      const left = groups.slice(0, bestStart).join(':');
      const right = groups.slice(bestStart + bestLen).join(':');
      return right ? `${left}::${right}` : `${left}::`;
    }
    return groups.join(':');
  } catch {
    return String(addr || '').replace(/\/\d+$/, '').trim();
  }
}

/** 对端 SID → ipv6_route.destination；带掩码且 plen∈[40,88] 时用该 plen，否则 /64 */
export function buildSrv6PeerRouteDestination(peerSidPrefix: string | undefined): string | undefined {
  const raw = String(peerSidPrefix ?? '').trim();
  if (!raw) return undefined;
  const parts = raw.split('/');
  const host = parts[0]?.trim();
  if (!host) return undefined;
  let plen = 64;
  if (parts.length > 1) {
    const n = Number(parts[1]);
    if (Number.isFinite(n) && n >= 40 && n <= 88) plen = Math.trunc(n);
  }
  const net = maskToIpv6Network(host, plen);
  return net ? `${net}/${plen}` : undefined;
}
