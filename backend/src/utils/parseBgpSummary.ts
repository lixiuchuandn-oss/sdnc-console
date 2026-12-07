/**
 * 解析 FRR/clish `show bgp summary` 多段输出（与 ibr-local-web 对齐）。
 * 对设备侧旧版 local-web 返回的扁平 neighbors，用 raw 重解析后下发。
 */

export type BgpNeighborRow = {
  id: string;
  neighbor: string;
  v: string;
  as: string;
  msg_rcvd: string;
  msg_sent: string;
  up_down: string;
  state: string;
  pfx_rcd: string;
  pfx_snt: string;
  desc: string;
  vrf: string;
  afi: string;
  section: string;
};

const NEIGHBOR_ADDR_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|(?=[0-9a-f:]*:)[0-9a-f:]+)$/i;
const SECTION_RE =
  /^(IPv[46]\s+(?:Unicast|VPN|Multicast|Labeled-Unicast)\s+Summary)\s+\(VRF\s+([^)]+)\):\s*$/i;

export function parseBgpSummaryNeighbors(raw: string): BgpNeighborRow[] {
  const neighbors: BgpNeighborRow[] = [];
  let vrf = 'default';
  let afi = 'ipv4-unicast';
  let section = 'IPv4 Unicast Summary (VRF default)';
  let pendingNeighbor: string | null = null;

  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;

    const sec = SECTION_RE.exec(t);
    if (sec) {
      pendingNeighbor = null;
      const title = (sec[1] || '').replace(/\s+/g, ' ');
      vrf = (sec[2] || 'default').trim();
      const lower = title.toLowerCase();
      if (lower.includes('vpn')) afi = lower.startsWith('ipv6') ? 'ipv6-vpn' : 'ipv4-vpn';
      else if (lower.includes('multicast')) afi = lower.startsWith('ipv6') ? 'ipv6-multicast' : 'ipv4-multicast';
      else if (lower.includes('labeled')) afi = lower.startsWith('ipv6') ? 'ipv6-labeled' : 'ipv4-labeled';
      else afi = lower.startsWith('ipv6') ? 'ipv6-unicast' : 'ipv4-unicast';
      section = `${title} (VRF ${vrf})`;
      continue;
    }

    if (/^Neighbor\b/i.test(t) || /^BGP\b/i.test(t) || /^Total number of neighbors/i.test(t)) {
      pendingNeighbor = null;
      continue;
    }
    if (/^RIB entries\b/i.test(t) || /^Peers\b/i.test(t) || /^BGP table version\b/i.test(t)) {
      pendingNeighbor = null;
      continue;
    }

    const parts = t.split(/\s+/);
    if (parts.length === 1 && NEIGHBOR_ADDR_RE.test(parts[0]!)) {
      pendingNeighbor = parts[0]!;
      continue;
    }

    let rowParts: string[];
    if (pendingNeighbor && parts.length >= 9 && /^\d+$/.test(parts[0]!)) {
      rowParts = [pendingNeighbor, ...parts];
      pendingNeighbor = null;
    } else {
      pendingNeighbor = null;
      rowParts = parts;
    }

    if (rowParts.length < 10 || !NEIGHBOR_ADDR_RE.test(rowParts[0]!)) continue;

    const neighbor = rowParts[0]!;
    const col9 = rowParts[9] ?? '';
    const numericPfx = /^\d+$/.test(col9);

    neighbors.push({
      id: `${vrf}|${afi}|${neighbor}`,
      neighbor,
      v: rowParts[1] ?? '',
      as: rowParts[2] ?? '',
      msg_rcvd: rowParts[3] ?? '',
      msg_sent: rowParts[4] ?? '',
      up_down: rowParts[8] ?? '',
      state: numericPfx ? 'Established' : col9,
      pfx_rcd: numericPfx ? col9 : '',
      pfx_snt: numericPfx ? (rowParts[10] ?? '') : (rowParts[10] ?? ''),
      desc: numericPfx ? (rowParts[11] ?? '') : (rowParts.slice(11).join(' ') || rowParts[11] || ''),
      vrf,
      afi,
      section,
    });
  }
  return neighbors;
}

export function normalizeBgpSummaryPayload(data: {
  raw?: string;
  neighbors?: Array<Record<string, unknown>>;
  [k: string]: unknown;
}): typeof data {
  const raw = typeof data.raw === 'string' ? data.raw : '';
  const fromApi = Array.isArray(data.neighbors) ? data.neighbors : [];
  if (!raw.includes('Summary (VRF')) return data;

  const needsReparse =
    fromApi.length === 0 ||
    fromApi.some((n) => {
      const state = String((n as { state?: unknown }).state ?? '');
      const vrf = (n as { vrf?: unknown }).vrf;
      const afi = (n as { afi?: unknown }).afi;
      return !vrf || !afi || /\d+\s+\d+\s+N\/A/i.test(state);
    });

  const parsed = parseBgpSummaryNeighbors(raw);
  if (!parsed.length) return data;
  if (!needsReparse && parsed.length <= fromApi.length) return data;
  return { ...data, neighbors: parsed };
}
