/**
 * WAN/LAN 身份以设备 PaaS GET /status 的 net_overview 为准（state.wan_pci / lan_pci），
 * 禁止用「按口名排序后的第一块 GE」猜测。
 */
import {
  ibrVrRowId,
  ibrVrRowManagementIp,
  isIbrVrStopped,
} from './ibrVrCatalog';
import {
  fetchIbrDeviceStatus,
  type IbrDeviceNetEntry,
  type IbrDeviceStatusResp,
} from '../../../../services/ibrDeviceOpsApi';

export type PaasNicEndpoint = {
  name: string;
  ipv4: string;
  ipv6: string;
};

export type PaasNicIdentity = {
  wan: PaasNicEndpoint;
  lan: PaasNicEndpoint;
};

function physicalIfaceKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, '');
}

function cleanAddr(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s || s === '-' || s.includes('未初始化')) return '';
  return s;
}

function endpointFromOverview(entry: IbrDeviceNetEntry | undefined, ipv6Fallback = ''): PaasNicEndpoint {
  return {
    name: String(entry?.name ?? '').trim(),
    ipv4: cleanAddr(entry?.ip),
    ipv6: cleanAddr(ipv6Fallback),
  };
}

export function parsePaasNicIdentityFromStatus(status: IbrDeviceStatusResp | null | undefined): PaasNicIdentity | null {
  if (!status || typeof status !== 'object') return null;
  const ov = status.net_overview;
  const wanPci = String(status.wan_pci ?? '').trim();
  const lanPci = String(status.lan_pci ?? '').trim();
  if (!ov?.wan && !ov?.lan && !wanPci && !lanPci) return null;
  const wan = endpointFromOverview(ov?.wan);
  const lan = endpointFromOverview(ov?.lan);
  if (!wan.name && !wan.ipv4 && !lan.name && !lan.ipv4) return null;
  return { wan, lan };
}

export function findPhysicalIfaceByName(
  ifaces: Array<Record<string, unknown>>,
  name: string,
): Record<string, unknown> | undefined {
  const key = physicalIfaceKey(name);
  if (!key) return undefined;
  return ifaces.find((iface) => physicalIfaceKey(String(iface.name || '')) === key);
}

async function mapPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const n = Math.max(1, concurrency);
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (true) {
        const i = next;
        next += 1;
        if (i >= items.length) return;
        out[i] = await fn(items[i] as T);
      }
    }),
  );
  return out;
}

/** 判断列表行是否已携带后端持久化或实时返回的 PaaS NIC 身份 */
export function hasValidPaasNicIdentity(row: Record<string, unknown>): boolean {
  const raw = row?.paasNicIdentity;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const id = raw as { wan?: PaasNicEndpoint; lan?: PaasNicEndpoint };
  return Boolean(
    id.wan?.name || id.wan?.ipv4 || id.wan?.ipv6 || id.lan?.name || id.lan?.ipv4 || id.lan?.ipv6,
  );
}

/** 仅对在线、已上报管理口 IP 且尚无缓存身份的实例回退直连 /device/status */
export function shouldProbePaasNicIdentity(
  row: Record<string, unknown>,
  forceProbe?: boolean,
): boolean {
  if (!ibrVrRowId(row)) return false;
  if (!forceProbe && hasValidPaasNicIdentity(row)) return false;
  if (isIbrVrStopped(row)) return false;
  if (!ibrVrRowManagementIp(row)) return false;
  return true;
}

/** 按 PaaS 身份给列表行挂 paasNicIdentity；跳过已缓存/已停止/无管理口实例，单台失败不影响其它行。 */
export async function attachPaasNicIdentityToVrRows<T extends Record<string, unknown>>(
  rows: T[],
  options?: {
    skipCache?: boolean;
    concurrency?: number;
    timeoutMs?: number;
    forceProbe?: boolean;
  },
): Promise<T[]> {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  const timeoutMs = options?.timeoutMs ?? 4000;
  const attached = await mapPool(rows, options?.concurrency ?? 4, async (row) => {
    const uuid = ibrVrRowId(row);
    if (!uuid || !shouldProbePaasNicIdentity(row, options?.forceProbe)) {
      return row;
    }
    try {
      const status = await fetchIbrDeviceStatus(uuid, {
        skipCache: options?.skipCache ?? true,
        timeoutMs,
      });
      const identity = parsePaasNicIdentityFromStatus(status);
      if (!identity) return row;
      return { ...row, paasNicIdentity: identity };
    } catch {
      return row;
    }
  });
  return attached;
}
