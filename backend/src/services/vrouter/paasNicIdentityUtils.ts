export type PaasNicEndpoint = {
  name: string;
  ipv4: string;
  ipv6: string;
};

export type PaasNicIdentity = {
  wan: PaasNicEndpoint;
  lan: PaasNicEndpoint;
  wan_pci?: string | null;
  lan_pci?: string | null;
};

const IPV4_RE = /^\d+\.\d+\.\d+\.\d+(?:\/\d+)?$/;
const LINK_LOCAL_V6_RE = /^fe[89ab][0-9a-f]?:/i;

function cleanAddr(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s || s === '-' || s.includes('未初始化')) return '';
  return s;
}

function splitTelemetryIp(raw: unknown): { ipv4: string; ipv6: string } {
  const cleaned = cleanAddr(raw);
  if (!cleaned) return { ipv4: '', ipv6: '' };
  const v4: string[] = [];
  const v6: string[] = [];
  for (const token of cleaned.split(/[\s,;]+/)) {
    const item = token.trim();
    if (!item) continue;
    if (IPV4_RE.test(item)) {
      v4.push(item);
      continue;
    }
    if (item.includes(':') && !LINK_LOCAL_V6_RE.test(item)) {
      v6.push(item);
    }
  }
  return { ipv4: v4.join(', '), ipv6: v6.join(', ') };
}

function normalizeEndpoint(raw: unknown): PaasNicEndpoint {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { name: '', ipv4: '', ipv6: '' };
  }
  const obj = raw as Record<string, unknown>;
  const name = cleanAddr(obj.name);
  const directV4 = cleanAddr(obj.ipv4);
  const directV6 = cleanAddr(obj.ipv6);
  const fallbackIp = cleanAddr(obj.ip);

  if (directV4 || directV6) {
    const splitV4 = splitTelemetryIp(directV4);
    const splitV6 = splitTelemetryIp(directV6);
    const v4 = splitV4.ipv4 || directV4;
    const v6 = [splitV4.ipv6, splitV6.ipv6 || directV6].filter(Boolean).join(', ');
    return { name, ipv4: v4, ipv6: v6 };
  }

  if (fallbackIp) {
    const split = splitTelemetryIp(fallbackIp);
    return { name, ipv4: split.ipv4, ipv6: split.ipv6 };
  }

  return { name, ipv4: '', ipv6: '' };
}

/**
 * 归一化设备上报的 nic_identity 或 GET /status 响应中的 net_overview。
 */
export function normalizePaasNicIdentity(raw: unknown): PaasNicIdentity | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const overview =
    obj.net_overview && typeof obj.net_overview === 'object' && !Array.isArray(obj.net_overview)
      ? (obj.net_overview as Record<string, unknown>)
      : null;

  const source = overview ?? obj;
  const wan = normalizeEndpoint(source.wan);
  const lan = normalizeEndpoint(source.lan);

  if (!wan.name && !wan.ipv4 && !wan.ipv6 && !lan.name && !lan.ipv4 && !lan.ipv6) {
    return null;
  }

  const wanPci = cleanAddr(obj.wan_pci) || null;
  const lanPci = cleanAddr(obj.lan_pci) || null;

  return {
    wan,
    lan,
    ...(wanPci ? { wan_pci: wanPci } : {}),
    ...(lanPci ? { lan_pci: lanPci } : {}),
  };
}

export function parsePaasNicIdentityJson(raw: string | null | undefined): PaasNicIdentity | null {
  if (!raw || typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return normalizePaasNicIdentity(JSON.parse(raw));
  } catch {
    return null;
  }
}
