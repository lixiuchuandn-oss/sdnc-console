import { AppDataSource } from '../../config/database';
import { logger } from '../../utils/logger';
import { SRv6Tunnel } from '../../entities/vRouter/SRv6Tunnel';
import type {
  Srv6BgpNeighborDelta,
  Srv6EndpointInjectedDelta,
  Srv6InjectedDelta,
  Srv6Ipv6RouteDelta,
  Srv6TunnelTrafficSnapshot,
} from '../../entities/vRouter/srv6Tunnel.types';
import { VRConfig } from '../../entities/vRouter/VRConfig';
import {
  ibrLocalWebClient,
  IbrLocalWebError,
  type IbrBgpNeighborRow,
  type IbrForwardingRouteRow,
} from '../../services/vrouter/ibrLocalWebClient';
import { computeCeFingerprint } from './srv6.archive';
import { reconcileSrv6Vr } from './srv6.reconcile';
import { formatIpv6HextetsCanonical, parseIpv6ToHextets } from './srv6.validation';

export type Srv6HealthStepStatus = 'pass' | 'warn' | 'fail' | 'skip';

export type Srv6HealthVerdict = 'healthy' | 'degraded' | 'critical' | 'unknown';

export type Srv6HealthStepKey = 'bgp' | 'privateBgp' | 'dataplane' | 'ceReach';

export type Srv6HealthStep = {
  key: Srv6HealthStepKey;
  status: Srv6HealthStepStatus;
  message: string;
};

export type Srv6HealthEndpoint = {
  slot: 'peA' | 'peB' | 'ceA' | 'ceB';
  vrUuid: string;
  vrName: string | null;
  reconcile: {
    issues: Array<{ code: string; message: string }>;
    tunnelCount: number;
  };
};

export type Srv6TunnelHealthReport = {
  tunnelId: string;
  name: string;
  lifecycleStatus: string;
  topology: 'S' | 'H' | null;
  hubPeSlot: 'peA' | 'peB' | null;
  hubBindings: SRv6Tunnel['hubBindings'];
  hasInjectedDelta: boolean;
  endpoints: Srv6HealthEndpoint[];
  steps: Srv6HealthStep[];
  checkedAt: string;
  verdict?: Srv6HealthVerdict;
  summary?: string;
  trafficSnapshot?: Srv6TunnelTrafficSnapshot | null;
};

const srv6HealthLog = logger.child('SRv6Health');

const SRV6_HEALTH_STEP_LABELS: Record<Srv6HealthStepKey, string> = {
  bgp: 'BGP 公网邻居',
  privateBgp: 'BGP 私网邻居',
  dataplane: 'SRv6 数据面',
  ceReach: 'CE A → CE B 可达性',
};

function isVbrasDownText(text: string): boolean {
  return (
    /clib_socket_init/i.test(text) ||
    /cli\.sock['"`\s):,-]*(?:Connection refused|No such file)/i.test(text) ||
    /failed to connect.*cli\.sock/i.test(text)
  );
}

export function hasRawDiagnosticNoise(text: string): boolean {
  return (
    /Command failed:/i.test(text) ||
    /\/rhos\/bin\//i.test(text) ||
    /clib_socket_init/i.test(text) ||
    /cli\.sock/i.test(text) ||
    /konfd\.socket/i.test(text) ||
    /Usage:\s*sed\b/i.test(text) ||
    /GNU sed/i.test(text) ||
    /ping statistics/i.test(text) ||
    /\bOutput:\s*/.test(text) ||
    /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|EHOSTUNREACH|ENETUNREACH/i.test(text)
  );
}

const PROBE_ERR_VBRAS_DOWN = '数据面服务（vbras）未运行';
const PROBE_ERR_KONFD_DOWN = '控制面服务（konfd）未运行';
const PROBE_ERR_NO_MGMT_IP = '未上报管理口 IP';
const PROBE_ERR_TIMEOUT = '设备探测超时';
const PROBE_ERR_MGMT_UNREACHABLE = '设备管理口不可达';

const CE_PING_BLOCKING_ERRORS = new Set<string>([
  PROBE_ERR_VBRAS_DOWN,
  PROBE_ERR_KONFD_DOWN,
  PROBE_ERR_NO_MGMT_IP,
  PROBE_ERR_TIMEOUT,
  PROBE_ERR_MGMT_UNREACHABLE,
]);

/** 源端 CE 实时探测已确认无法经数据面发包或不可达时，返回可读的跳过说明；否则返回 null。 */
export function formatCePingBlockedDetail(
  sourceProbeError: string | null | undefined,
): string | null {
  const reason = String(sourceProbeError ?? '').trim();
  if (!reason || !CE_PING_BLOCKING_ERRORS.has(reason)) return null;
  return `源端${reason}，未发起探测`;
}

export function formatSrv6ProbeError(raw: unknown, kind: 'probe' | 'ping' = 'probe'): string {
  const fallback = kind === 'ping' ? 'Ping 探测失败' : '读取设备状态失败';
  const text = String(raw ?? '').trim();
  if (!text) return fallback;

  if (isVbrasDownText(text)) {
    return PROBE_ERR_VBRAS_DOWN;
  }
  if (
    /konfd\.socket['"`\s):,-]*(?:Connection refused|No such file|Cannot connect)|failed to connect.*konfd\.socket/i.test(
      text,
    )
  ) {
    return PROBE_ERR_KONFD_DOWN;
  }
  if (
    /Exiting:\s*failed to connect to any daemons|Is the bgpd daemon running|Can't connect to .*bgpd|vtysh.*(?:failed|not found)/i.test(
      text,
    )
  ) {
    return 'BGP 服务未运行';
  }
  if (/尚未上报管理口\s*IP/i.test(text)) {
    return PROBE_ERR_NO_MGMT_IP;
  }
  if (
    /无法连接设备\s*local-web[\s\S]*(?:ETIMEDOUT|timeout)|ETIMEDOUT|timeout of \d+\s*ms exceeded|\btimed?\s*out\b/i.test(
      text,
    )
  ) {
    return PROBE_ERR_TIMEOUT;
  }
  if (/无法连接设备\s*local-web|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH/i.test(text)) {
    return PROBE_ERR_MGMT_UNREACHABLE;
  }
  if (/尚未提供北向 API|未提供 ping 接口|返回了前端页面/i.test(text)) {
    return '设备 Console 版本不支持该接口';
  }
  const httpMatch = /返回\s*HTTP\s*(\d{3})/i.exec(text);
  if (httpMatch) {
    const code = Number(httpMatch[1]);
    if (code === 401 || code === 403) return '设备鉴权失败';
    if (code === 404) return '设备暂不支持该巡检接口';
    if (code >= 500) return '设备接口返回异常';
    return '设备请求失败';
  }
  if (kind === 'ping') {
    if (/Network is unreachable|No route to host/i.test(text)) {
      return '不可达（无路由）';
    }
    if (/Name or service not known|Temporary failure in name resolution|bad address/i.test(text)) {
      return '目标地址无法解析';
    }
  }
  if (hasRawDiagnosticNoise(text) || /<!DOCTYPE|<html/i.test(text) || /^Error:\s*/i.test(text)) {
    return kind === 'ping' ? 'Ping 执行失败' : '设备命令执行失败';
  }

  const compact = text.replace(/\s+/g, ' ').trim();
  if (!compact) return fallback;
  return compact.length > 80 ? `${compact.slice(0, 79)}…` : compact;
}

export function formatSrv6PingFailure(
  rawError: unknown,
  stats?: { sent?: number | null; received?: number | null; packetLoss?: string | null } | null,
): string {
  const formatLoss = (v: unknown): string => {
    const s = String(v ?? '').trim();
    if (!s) return '';
    return /^\d+(?:\.\d+)?$/.test(s) ? `${s}%` : s;
  };

  if (
    stats &&
    typeof stats.sent === 'number' &&
    Number.isFinite(stats.sent) &&
    stats.sent > 0 &&
    typeof stats.received === 'number' &&
    Number.isFinite(stats.received) &&
    stats.received >= 0
  ) {
    const loss = formatLoss(stats.packetLoss);
    return `不可达（发 ${stats.sent} 收 ${stats.received}${loss ? `，丢包 ${loss}` : ''}）`;
  }

  const text = String(rawError ?? '').trim();
  const m = /(\d+)\s+packets transmitted,\s*(\d+)\s+(?:packets\s+)?received(?:,\s*[^,]*?([\d.]+%)\s*packet loss)?/i.exec(
    text,
  );
  if (m && Number(m[1]) > 0) {
    const loss = formatLoss(m[3]);
    return `不可达（发 ${m[1]} 收 ${m[2]}${loss ? `，丢包 ${loss}` : ''}）`;
  }

  return formatSrv6ProbeError(rawError, 'ping');
}

export function sanitizeSrv6StepMessage(message: unknown, key?: Srv6HealthStepKey): string {
  const raw = String(message ?? '').trim();
  if (!raw) return '';
  if (!hasRawDiagnosticNoise(raw) && !/[\r\n]/.test(raw) && raw.length <= 480) {
    return raw;
  }

  const kind: 'probe' | 'ping' = key === 'ceReach' ? 'ping' : 'probe';
  const cleanSegment = (seg: string): string => {
    const lead = /^(未通过\s+\d+\/\d+：)([\s\S]*)$/.exec(seg);
    if (lead) return `${lead[1]}${cleanSegment(lead[2])}`;

    const unreach = /^(.*?)设备不可达（([\s\S]*)）$/.exec(seg);
    if (unreach) return `${unreach[1]}${formatSrv6ProbeError(unreach[2], 'probe')}`;

    const pingLine = /^(CE [AB] → CE [AB] LAN [^：]+：)([\s\S]*)$/.exec(seg);
    if (pingLine) {
      return `${pingLine[1]}${
        hasRawDiagnosticNoise(pingLine[2])
          ? formatSrv6PingFailure(pingLine[2])
          : pingLine[2].replace(/\s+/g, ' ').trim()
      }`;
    }

    const keyed = /^([^：]{1,80}：)([\s\S]*)$/.exec(seg);
    if (keyed && hasRawDiagnosticNoise(keyed[2])) {
      return `${keyed[1]}${
        kind === 'ping'
          ? formatSrv6PingFailure(keyed[2])
          : formatSrv6ProbeError(keyed[2], 'probe')
      }`;
    }

    if (hasRawDiagnosticNoise(seg)) {
      return kind === 'ping'
        ? formatSrv6PingFailure(seg)
        : formatSrv6ProbeError(seg, 'probe');
    }

    const compact = seg.replace(/\s+/g, ' ').trim();
    return compact.length > 140 ? `${compact.slice(0, 139)}…` : compact;
  };

  const joined = raw
    .split('；')
    .map(cleanSegment)
    .filter(Boolean)
    .join('；');
  return joined.length > 480 ? `${joined.slice(0, 479)}…` : joined;
}

export function sanitizeSrv6HealthReport(
  report: Srv6TunnelHealthReport,
): Srv6TunnelHealthReport {
  const steps = (Array.isArray(report.steps) ? report.steps : []).map((s) => ({
    ...s,
    message: sanitizeSrv6StepMessage(s.message, s.key),
  }));
  const computed = evaluateSrv6HealthVerdict(steps);
  const rawSummary = typeof report.summary === 'string' ? report.summary.trim() : '';
  const replaceSummary =
    !rawSummary ||
    hasRawDiagnosticNoise(rawSummary) ||
    /[\r\n]/.test(rawSummary) ||
    rawSummary.length > 120 ||
    rawSummary.includes('设备不可达（') ||
    /^(?:未通过\s+\d+\/\d+：|CE [AB] → CE [AB] LAN )/.test(rawSummary);
  return {
    ...report,
    steps,
    summary: replaceSummary ? computed.summary : rawSummary,
  };
}

export function evaluateSrv6HealthVerdict(
  steps: Srv6HealthStep[],
): { verdict: Srv6HealthVerdict; summary: string } {
  if (!steps.length) {
    return { verdict: 'unknown', summary: '暂无巡检数据' };
  }
  const failed = steps.filter((s) => s.status === 'fail');
  const warned = steps.filter((s) => s.status === 'warn');
  if (failed.length > 0) {
    const failedLabels = failed
      .map((s) => SRV6_HEALTH_STEP_LABELS[s.key] || s.key)
      .join('、');
    const warnSuffix = warned.length > 0 ? `；${warned.length} 项警告` : '';
    return {
      verdict: 'critical',
      summary: `${failed.length} 项未通过：${failedLabels}${warnSuffix}`,
    };
  }
  if (warned.length > 0) {
    const warnLabels = warned
      .map((s) => SRV6_HEALTH_STEP_LABELS[s.key] || s.key)
      .join('、');
    return {
      verdict: 'degraded',
      summary: `${warned.length} 项存在降级提示：${warnLabels}`,
    };
  }
  const passed = steps.filter((s) => s.status === 'pass').length;
  const skipped = steps.filter((s) => s.status === 'skip').length;
  if (passed > 0) {
    return {
      verdict: 'healthy',
      summary:
        skipped > 0
          ? `隧道巡检通过（${passed} 项通过，${skipped} 项跳过）`
          : '隧道巡检全部通过（BGP、数据面与 CE 双向互通正常）',
    };
  }
  return { verdict: 'unknown', summary: '巡检结果待确认' };
}

const tunnelRepo = () => AppDataSource.getRepository(SRv6Tunnel);
const vrRepo = () => AppDataSource.getRepository(VRConfig);

export type ExpectNeighbor = {
  slot: 'peA' | 'peB' | 'ceA' | 'ceB';
  vrUuid: string;
  remoteIp: string;
  kind: 'public' | 'private';
};

/** 归一化邻居地址（含 IPv6 RFC 5952 规范化与 CIDR 前缀），便于匹配 IPv4 / IPv6 */
export function normalizeNeighborIp(ip: string): string {
  const cleaned = String(ip || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!cleaned) return '';

  const slashIdx = cleaned.indexOf('/');
  const hostRaw = slashIdx >= 0 ? cleaned.slice(0, slashIdx) : cleaned;
  const host = hostRaw.replace(/^\[|\]$/g, '');
  const suffix = slashIdx >= 0 ? cleaned.slice(slashIdx) : '';
  if (host.includes(':')) {
    const hextets = parseIpv6ToHextets(host);
    if (hextets) {
      return `${formatIpv6HextetsCanonical(hextets)}${suffix}`;
    }
  }
  return cleaned;
}

export function isBgpSessionUp(state: string | undefined | null): boolean {
  const s = String(state ?? '').trim();
  if (!s) return false;
  if (/^established$/i.test(s)) return true;
  // FRR summary 在 Established 时第 10 列是前缀数（纯数字）
  if (/^\d+$/.test(s)) return true;
  return false;
}

function isPublicBgpBlock(b: unknown): boolean {
  if (!b || typeof b !== 'object') return false;
  const vrf = (b as Record<string, unknown>).vrf;
  return vrf === undefined || vrf === null || vrf === 0 || vrf === '0';
}

/** 与档案注入一致：公网 BGP 块下标（VRF 0 / publicBgpIndex） */
export function resolvePublicBgpIndex(cfg: Record<string, unknown> | null | undefined): number {
  if (!cfg || typeof cfg !== 'object') return 0;
  const pe = cfg.pe;
  const peObj = pe && typeof pe === 'object' ? (pe as Record<string, unknown>) : undefined;
  const pc = peObj?.publicConfig;
  const pcObj = pc && typeof pc === 'object' ? (pc as Record<string, unknown>) : undefined;
  if (pcObj && typeof pcObj.publicBgpIndex === 'number' && Number.isFinite(pcObj.publicBgpIndex)) {
    return pcObj.publicBgpIndex;
  }
  if (peObj && typeof peObj.publicBgpIndex === 'number' && Number.isFinite(peObj.publicBgpIndex)) {
    return peObj.publicBgpIndex;
  }
  const bgpArr = Array.isArray(cfg.bgp) ? cfg.bgp : [];
  const pubIdx = bgpArr.findIndex(isPublicBgpBlock);
  return pubIdx >= 0 ? pubIdx : 0;
}

export function parseVrConfigJson(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function slotDelta(
  injected: Srv6InjectedDelta | null | undefined,
  slot: keyof Srv6InjectedDelta,
): Srv6EndpointInjectedDelta | undefined {
  if (!injected || typeof injected !== 'object') return undefined;
  return injected[slot];
}

function neighborsOf(delta: Srv6EndpointInjectedDelta | undefined): Srv6BgpNeighborDelta[] {
  return Array.isArray(delta?.neighbors) ? delta!.neighbors! : [];
}

/**
 * 按档案区分公网 / 私网邻居意图：
 * - PE：bgpIndex === 公网块下标 → 公网；否则私网（PE–CE VRF）
 * - CE：邻居一律视为私网（指向 PE 内网）
 */
export function collectExpectedNeighbors(input: {
  tunnel: Pick<SRv6Tunnel, 'peA' | 'peB' | 'ceA' | 'ceB' | 'injectedDelta'>;
  publicBgpIndexBySlot: Partial<Record<'peA' | 'peB', number>>;
}): { public: ExpectNeighbor[]; private: ExpectNeighbor[] } {
  const publicList: ExpectNeighbor[] = [];
  const privateList: ExpectNeighbor[] = [];
  const delta = (input.tunnel.injectedDelta || null) as Srv6InjectedDelta | null;

  const pushPe = (slot: 'peA' | 'peB') => {
    const vrUuid = String(input.tunnel[slot] || '').trim();
    if (!vrUuid) return;
    const pubIdx = input.publicBgpIndexBySlot[slot] ?? 0;
    for (const n of neighborsOf(slotDelta(delta, slot))) {
      const remoteIp = String(n.remote_ip || '').trim();
      if (!remoteIp) continue;
      const kind = Number(n.bgpIndex) === Number(pubIdx) ? 'public' : 'private';
      const row: ExpectNeighbor = { slot, vrUuid, remoteIp, kind };
      if (kind === 'public') publicList.push(row);
      else privateList.push(row);
    }
  };

  const pushCe = (slot: 'ceA' | 'ceB') => {
    const vrUuid = String(input.tunnel[slot] || '').trim();
    if (!vrUuid) return;
    for (const n of neighborsOf(slotDelta(delta, slot))) {
      const remoteIp = String(n.remote_ip || '').trim();
      if (!remoteIp) continue;
      privateList.push({ slot, vrUuid, remoteIp, kind: 'private' });
    }
  };

  pushPe('peA');
  pushPe('peB');
  pushCe('ceA');
  pushCe('ceB');
  return { public: publicList, private: privateList };
}

export function findLiveNeighbor<T extends { neighbor?: string; state?: string | null }>(
  rows: T[] | undefined,
  remoteIp: string,
): T | undefined {
  const want = normalizeNeighborIp(remoteIp);
  if (!want) return undefined;
  const matches = (rows || []).filter(
    (r) => normalizeNeighborIp(String(r.neighbor || '')) === want,
  );
  return matches.find((r) => isBgpSessionUp(r.state)) ?? matches[0];
}

export type BgpProbeResult = { ok: true; rows: IbrBgpNeighborRow[] } | { ok: false; error: string };

async function loadBgpRows(vrUuid: string): Promise<BgpProbeResult> {
  try {
    const managementIp = await ibrLocalWebClient.getManagementIpForVr(vrUuid);
    const data = await ibrLocalWebClient.getForwardingBgpSummary(managementIp);
    if (data?.error) {
      const rawErr = String(data.error);
      srv6HealthLog.debug(`loadBgpRows failed vr=${vrUuid}:`, rawErr);
      return { ok: false, error: formatSrv6ProbeError(rawErr, 'probe') };
    }
    return { ok: true, rows: Array.isArray(data?.neighbors) ? data.neighbors : [] };
  } catch (e: unknown) {
    const msg =
      e instanceof IbrLocalWebError
        ? e.message
        : e instanceof Error
          ? e.message
          : '读取 BGP summary 失败';
    srv6HealthLog.debug(`loadBgpRows failed vr=${vrUuid}:`, msg);
    return { ok: false, error: formatSrv6ProbeError(msg, 'probe') };
  }
}

/**
 * 在同一次巡检内复用 `privateBgp` 对各 VR 的实时探测 Promise：
 * - 仅对在 `privateExpectations` 中出现的 VR 复用结果；
 * - 无论 `evaluateNeighborGroup` 与 `evaluateCeReach` 谁先调用，同一 VR 只触发一次实时探测；
 * - 未出现在 `privateExpectations` 中的 VR 直接返回 null（由 `evaluateCeReach` 回退正常 ping）。
 */
export function createPrivateBgpProbeReuse(
  privateExpectations: ReadonlyArray<Pick<ExpectNeighbor, 'vrUuid'>>,
  loadRows: (vrUuid: string) => Promise<BgpProbeResult> = loadBgpRows,
): {
  loadPrivateBgpRows: (vrUuid: string) => Promise<BgpProbeResult>;
  getSourceProbeError: (vrUuid: string) => Promise<string | null>;
} {
  const privateBgpVrs = new Set(privateExpectations.map((e) => e.vrUuid));
  const cache = new Map<string, Promise<BgpProbeResult>>();
  const loadPrivateBgpRows = (vrUuid: string): Promise<BgpProbeResult> => {
    let pending = cache.get(vrUuid);
    if (!pending) {
      pending = loadRows(vrUuid);
      cache.set(vrUuid, pending);
    }
    return pending;
  };
  const getSourceProbeError = async (vrUuid: string): Promise<string | null> => {
    if (!privateBgpVrs.has(vrUuid)) return null;
    const probe = await loadPrivateBgpRows(vrUuid);
    return probe.ok ? null : probe.error;
  };
  return { loadPrivateBgpRows, getSourceProbeError };
}

export async function evaluateNeighborGroup(
  expectations: ExpectNeighbor[],
  label: 'public' | 'private',
  loadRows: (vrUuid: string) => Promise<BgpProbeResult> = loadBgpRows,
): Promise<Srv6HealthStep> {
  const key: Srv6HealthStepKey = label === 'public' ? 'bgp' : 'privateBgp';
  if (!expectations.length) {
    return {
      key,
      status: 'fail',
      message:
        label === 'public'
          ? '档案中无 BGP 公网邻居意图（injectedDelta）；请用向导重新保存隧道'
          : '档案中无 BGP 私网邻居意图（PE–CE / CE–PE）；请用向导重新保存隧道',
    };
  }

  const byVr = new Map<string, ExpectNeighbor[]>();
  for (const exp of expectations) {
    const list = byVr.get(exp.vrUuid) || [];
    list.push(exp);
    byVr.set(exp.vrUuid, list);
  }

  const fails: string[] = [];
  const passes: string[] = [];

  await Promise.all(
    [...byVr.entries()].map(async ([vrUuid, exps]) => {
      const live = await loadRows(vrUuid);
      if (!live.ok) {
        for (const e of exps) {
          fails.push(`${e.slot} → ${e.remoteIp}：${live.error}`);
        }
        return;
      }
      for (const e of exps) {
        const row = findLiveNeighbor(live.rows, e.remoteIp);
        if (!row) {
          fails.push(`${e.slot} → ${e.remoteIp}：未在 BGP summary 中找到`);
          continue;
        }
        if (!isBgpSessionUp(row.state)) {
          const stateText = String(row.state || 'unknown').replace(/\s+/g, ' ').trim();
          const shortState = stateText.length > 32 ? `${stateText.slice(0, 31)}…` : stateText;
          fails.push(`${e.slot} → ${e.remoteIp}：会话状态 ${shortState || 'unknown'}`);
          continue;
        }
        passes.push(`${e.slot} → ${e.remoteIp}`);
      }
    }),
  );

  if (fails.length) {
    return {
      key,
      status: 'fail',
      message: `未通过 ${fails.length}/${expectations.length}：${fails.slice(0, 6).join('；')}${
        fails.length > 6 ? '…' : ''
      }`,
    };
  }
  return {
    key,
    status: 'pass',
    message: `BGP ${label === 'public' ? '公网' : '私网'}邻居均已 Established（${passes.length}）`,
  };
}

type ExpectSidRoute = {
  slot: 'peA' | 'peB';
  vrUuid: string;
  destination: string;
  via: string;
};

/** 仅 SID/对端 locator 静态路由；排除 VRF 默认 ::/0（nexthop-vrf） */
export function isSidRouteExpectation(route: Pick<Srv6Ipv6RouteDelta, 'destination' | 'via'>): boolean {
  const dest = String(route.destination || '').trim().toLowerCase();
  const via = String(route.via || '').trim().toLowerCase();
  if (!dest || dest === '::/0') return false;
  if (via.includes('nexthop-vrf')) return false;
  return true;
}

export function collectExpectedSidRoutes(input: {
  tunnel: Pick<SRv6Tunnel, 'peA' | 'peB' | 'injectedDelta'>;
}): ExpectSidRoute[] {
  const delta = (input.tunnel.injectedDelta || null) as Srv6InjectedDelta | null;
  const out: ExpectSidRoute[] = [];
  for (const slot of ['peA', 'peB'] as const) {
    const vrUuid = String(input.tunnel[slot] || '').trim();
    if (!vrUuid) continue;
    const routes = slotDelta(delta, slot)?.ipv6Routes;
    if (!Array.isArray(routes)) continue;
    for (const r of routes) {
      if (!isSidRouteExpectation(r)) continue;
      const destination = String(r.destination || '').trim();
      const via = String(r.via || '').trim();
      if (!destination) continue;
      out.push({ slot, vrUuid, destination, via });
    }
  }
  return out;
}

/** 设备 IPv6 路由表是否出现档案 SID 前缀（via 有则尽量匹配下一跳） */
export function sidRoutePresentInLive(
  routes: IbrForwardingRouteRow[] | undefined,
  raw: string | undefined,
  destination: string,
  via?: string,
): boolean {
  const dest = normalizeNeighborIp(destination);
  if (!dest) return false;
  const viaN = via ? normalizeNeighborIp(via) : '';
  const viaSkip = !viaN || viaN.includes('nexthop-vrf');

  for (const r of routes || []) {
    if (normalizeNeighborIp(r.prefix) !== dest) continue;
    if (viaSkip) return true;
    const nh = normalizeNeighborIp(String(r.next_hop || '').replace(/,$/, ''));
    if (!nh || nh === viaN) return true;
  }

  const blob = `${raw || ''}\n${(routes || []).map((r) => r.raw || '').join('\n')}`.toLowerCase();
  return blob.includes(dest);
}

async function loadIpv6Routes(vrUuid: string): Promise<
  | { ok: true; routes: IbrForwardingRouteRow[]; raw: string }
  | { ok: false; error: string }
> {
  try {
    const managementIp = await ibrLocalWebClient.getManagementIpForVr(vrUuid);
    const data = await ibrLocalWebClient.getForwardingIpv6Routes(managementIp);
    if (data?.error) {
      const rawErr = String(data.error);
      srv6HealthLog.debug(`loadIpv6Routes failed vr=${vrUuid}:`, rawErr);
      return { ok: false, error: formatSrv6ProbeError(rawErr, 'probe') };
    }
    return {
      ok: true,
      routes: Array.isArray(data?.routes) ? data.routes : [],
      raw: String(data?.raw_output || data?.output || ''),
    };
  } catch (e: unknown) {
    const msg =
      e instanceof IbrLocalWebError
        ? e.message
        : e instanceof Error
          ? e.message
          : '读取 IPv6 路由失败';
    srv6HealthLog.debug(`loadIpv6Routes failed vr=${vrUuid}:`, msg);
    return { ok: false, error: formatSrv6ProbeError(msg, 'probe') };
  }
}

async function evaluateDataplane(tunnel: SRv6Tunnel): Promise<Srv6HealthStep> {
  const expectations = collectExpectedSidRoutes({ tunnel });
  if (!expectations.length) {
    return {
      key: 'dataplane',
      status: 'fail',
      message: '档案中无 SRv6 SID 路由意图（injectedDelta.ipv6Routes）；请用向导重新保存隧道',
    };
  }

  const byVr = new Map<string, ExpectSidRoute[]>();
  for (const exp of expectations) {
    const list = byVr.get(exp.vrUuid) || [];
    list.push(exp);
    byVr.set(exp.vrUuid, list);
  }

  const fails: string[] = [];
  const passes: string[] = [];

  await Promise.all(
    [...byVr.entries()].map(async ([vrUuid, exps]) => {
      const live = await loadIpv6Routes(vrUuid);
      if (!live.ok) {
        for (const e of exps) {
          fails.push(`${e.slot} ${e.destination}：${live.error}`);
        }
        return;
      }
      for (const e of exps) {
        if (sidRoutePresentInLive(live.routes, live.raw, e.destination, e.via)) {
          passes.push(`${e.slot} ${e.destination}`);
        } else {
          fails.push(`${e.slot} ${e.destination} via ${e.via || '-'}：IPv6 路由表未命中`);
        }
      }
    }),
  );

  if (fails.length) {
    return {
      key: 'dataplane',
      status: 'fail',
      message: `未通过 ${fails.length}/${expectations.length}：${fails.slice(0, 6).join('；')}${
        fails.length > 6 ? '…' : ''
      }`,
    };
  }
  return {
    key: 'dataplane',
    status: 'pass',
    message: `SRv6 SID 路由均已出现在设备 IPv6 表（${passes.length}）`,
  };
}

async function pingOnce(
  fromVrUuid: string,
  targetIp: string,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const managementIp = await ibrLocalWebClient.getManagementIpForVr(fromVrUuid);
    const res = await ibrLocalWebClient.ping(managementIp, { target: targetIp, repeat: 3 });
    if (res.ok) {
      const loss = res.stats?.packetLoss != null ? `，丢包 ${res.stats.packetLoss}` : '';
      return { ok: true, detail: `${targetIp} 可达${loss}` };
    }
    if (res.error) {
      srv6HealthLog.debug(`ping failed from=${fromVrUuid} target=${targetIp}:`, res.error);
    }
    return {
      ok: false,
      detail: formatSrv6PingFailure(res.error, res.stats),
    };
  } catch (e: unknown) {
    const msg =
      e instanceof IbrLocalWebError
        ? e.message
        : e instanceof Error
          ? e.message
          : 'ping 请求失败';
    srv6HealthLog.debug(`ping error from=${fromVrUuid} target=${targetIp}:`, msg);
    return { ok: false, detail: formatSrv6PingFailure(msg) };
  }
}

async function resolveCeLanIpv4(
  tunnel: Pick<SRv6Tunnel, 'endpointFingerprint'>,
  slot: 'ceA' | 'ceB',
  vrUuid: string,
): Promise<string> {
  const fromFp = String(tunnel.endpointFingerprint?.[slot]?.lanIpv4 || '').trim();
  if (fromFp) return fromFp;
  const vr = await vrRepo().findOne({
    where: { uuid: vrUuid },
    select: ['uuid', 'config_json'],
  });
  const cfg = parseVrConfigJson(vr?.config_json);
  if (!cfg) return '';
  return String(computeCeFingerprint(cfg).lanIpv4 || '').trim();
}

export type CeReachOptions = {
  getSourceProbeError?: (vrUuid: string) => Promise<string | null> | string | null;
  ping?: (fromVrUuid: string, targetIp: string) => Promise<{ ok: boolean; detail: string }>;
};

export async function evaluateCeReach(
  tunnel: Pick<SRv6Tunnel, 'ceA' | 'ceB' | 'endpointFingerprint'>,
  options?: CeReachOptions,
): Promise<Srv6HealthStep> {
  const ceA = String(tunnel.ceA || '').trim();
  const ceB = String(tunnel.ceB || '').trim();
  if (!ceA || !ceB) {
    return {
      key: 'ceReach',
      status: 'fail',
      message: '隧道未绑定 CE A / CE B，无法探测互通',
    };
  }

  const [ipA, ipB] = await Promise.all([
    resolveCeLanIpv4(tunnel, 'ceA', ceA),
    resolveCeLanIpv4(tunnel, 'ceB', ceB),
  ]);
  if (!ipA || !ipB) {
    return {
      key: 'ceReach',
      status: 'fail',
      message: '缺少 CE LAN IPv4（请确认 CE 角色向导已配置 LAN，或重新保存隧道档案）',
    };
  }

  const pingFn = options?.ping ?? pingOnce;
  const checkDirection = async (
    fromVrUuid: string,
    targetIp: string,
  ): Promise<{ ok: boolean; detail: string }> => {
    const sourceError = options?.getSourceProbeError
      ? await options.getSourceProbeError(fromVrUuid)
      : null;
    const blocked = formatCePingBlockedDetail(sourceError);
    if (blocked) {
      return { ok: false, detail: blocked };
    }
    return pingFn(fromVrUuid, targetIp);
  };

  const [a2b, b2a] = await Promise.all([checkDirection(ceA, ipB), checkDirection(ceB, ipA)]);
  if (a2b.ok && b2a.ok) {
    return {
      key: 'ceReach',
      status: 'pass',
      message: `CE A LAN → CE B LAN（${a2b.detail}）；CE B LAN → CE A LAN（${b2a.detail}）`,
    };
  }
  const parts: string[] = [];
  if (!a2b.ok) parts.push(`CE A → CE B LAN ${ipB}：${a2b.detail}`);
  if (!b2a.ok) parts.push(`CE B → CE A LAN ${ipA}：${b2a.detail}`);
  return {
    key: 'ceReach',
    status: 'fail',
    message: parts.join('；'),
  };
}

export async function buildSrv6TunnelHealth(tunnelId: string): Promise<Srv6TunnelHealthReport | null> {
  const id = String(tunnelId || '').trim();
  if (!id) return null;
  const tunnel = await tunnelRepo().findOne({ where: { id } });
  if (!tunnel) return null;

  const slots: Array<'peA' | 'peB' | 'ceA' | 'ceB'> = ['peA', 'peB', 'ceA', 'ceB'];
  const endpoints: Srv6HealthEndpoint[] = [];
  const publicBgpIndexBySlot: Partial<Record<'peA' | 'peB', number>> = {};

  for (const slot of slots) {
    const vrUuid = String(tunnel[slot] || '').trim();
    if (!vrUuid) {
      endpoints.push({
        slot,
        vrUuid: '',
        vrName: null,
        reconcile: { issues: [{ code: 'MISSING_ENDPOINT', message: '端点未绑定' }], tunnelCount: 0 },
      });
      continue;
    }
    const vr = await vrRepo().findOne({
      where: { uuid: vrUuid },
      select: ['uuid', 'name', 'config_json'],
    });
    if ((slot === 'peA' || slot === 'peB') && vr?.config_json) {
      publicBgpIndexBySlot[slot] = resolvePublicBgpIndex(parseVrConfigJson(vr.config_json));
    }
    const item = await reconcileSrv6Vr(vrUuid);
    endpoints.push({
      slot,
      vrUuid,
      vrName: vr?.name ?? item.vrName ?? null,
      reconcile: {
        issues: item.issues.map((i) => ({ code: i.code, message: i.message })),
        tunnelCount: item.tunnelCount,
      },
    });
  }

  const hasInjectedDelta = Boolean(
    tunnel.injectedDelta &&
      typeof tunnel.injectedDelta === 'object' &&
      Object.keys(tunnel.injectedDelta as object).length > 0,
  );

  const expected = collectExpectedNeighbors({ tunnel, publicBgpIndexBySlot });
  const { loadPrivateBgpRows, getSourceProbeError } = createPrivateBgpProbeReuse(expected.private);

  const [bgpStep, privateStep, dataplaneStep, ceReachStep] = await Promise.all([
    evaluateNeighborGroup(expected.public, 'public'),
    evaluateNeighborGroup(expected.private, 'private', loadPrivateBgpRows),
    evaluateDataplane(tunnel),
    evaluateCeReach(tunnel, { getSourceProbeError }),
  ]);

  const steps: Srv6HealthStep[] = [bgpStep, privateStep, dataplaneStep, ceReachStep];
  const { verdict, summary } = evaluateSrv6HealthVerdict(steps);

  return {
    tunnelId: tunnel.id,
    name: tunnel.name,
    lifecycleStatus: tunnel.status,
    topology: tunnel.tunnelTopology ?? null,
    hubPeSlot: tunnel.hubPeSlot ?? null,
    hubBindings: tunnel.hubBindings ?? null,
    hasInjectedDelta,
    endpoints,
    steps,
    checkedAt: new Date().toISOString(),
    verdict,
    summary,
  };
}
