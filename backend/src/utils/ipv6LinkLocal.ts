/**
 * IPv6 链路本地地址（fe80::/10，RFC 4291）识别与设备下发路由字段清洗。
 * 仅当 ipv6_route[].via 为链路本地地址且携带出接口 dev 时，下发须保留 dev；
 * 全局单播、nexthop-vrf 等场景继续剥离 dev，保持与历史设备行为完全一致。
 */

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** 解析纯 IPv6 主机地址为 8 个 16-bit hextet（不含 /prefix、IPv4 嵌入或空白）。 */
function parseIpv6HostHextets(host: string): number[] | null {
  if (!host || host.includes('/') || host.includes('.')) return null;
  const halves = host.split('::');
  if (halves.length > 2) return null;

  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const fill = 8 - left.length - right.length;
    if (fill < 1) return null;
    groups = [...left, ...Array<string>(fill).fill('0'), ...right];
  } else {
    groups = host.split(':');
  }

  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

/**
 * 判断 via 是否为纯链路本地 IPv6 主机地址（fe80::/10）。
 * 拒绝空值、nexthop-vrf、带 /mask 的网段及畸形字符串。
 */
export function isLinkLocalIpv6Host(raw: unknown): boolean {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || /^nexthop-vrf/i.test(trimmed)) return false;
  const hextets = parseIpv6HostHextets(trimmed);
  if (!hextets) return false;
  return (hextets[0]! & 0xffc0) === 0xfe80;
}

/**
 * 清洗单条 ipv6_route 供设备下发/对账：
 * - via 为链路本地地址（fe80::/10）且 dev 非空：保留 trimmed dev
 * - 其它场景（全局 IPv6、nexthop-vrf、无 via）：删除 dev
 */
export function sanitizeIpv6RouteItemForDevice(item: unknown): unknown {
  if (!isPlainObject(item)) return item;
  const row: Record<string, unknown> = { ...item };
  const trimmedDev = String(row.dev ?? '').trim();
  if (isLinkLocalIpv6Host(row.via) && trimmedDev) {
    row.dev = trimmedDev;
  } else {
    delete row.dev;
  }
  return row;
}
