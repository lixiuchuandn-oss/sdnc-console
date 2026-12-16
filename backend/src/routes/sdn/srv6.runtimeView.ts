import type { IbrHaGroup } from '../../entities/vRouter/IbrHaGroup';
import type { SRv6Tunnel } from '../../entities/vRouter/SRv6Tunnel';
import type { Srv6TunnelTrafficSnapshot } from '../../entities/vRouter/srv6Tunnel.types';
import type { HaGroupLiveReport, HaLiveVerdict } from '../../services/vrouter/haGroupInspect';
import type { Srv6HealthVerdict, Srv6TunnelHealthReport } from './srv6.health';

export type Srv6EndpointRuntime = {
  healthStatus: string | null;
};

export type Srv6HaSlotRuntime = {
  haGroupId: string;
  haGroupName: string;
  memberRole: 'primary' | 'backup';
  lastLiveStatus: HaLiveVerdict | null;
  lastLiveSummary: string | null;
  lastLiveCheckedAt: string | null;
  primaryDown: boolean | null;
  peerVrUuid: string;
  peerHealthStatus: string | null;
};

export type Srv6TunnelRuntimeProjection = {
  endpointRuntime: Record<'peA' | 'peB' | 'ceA' | 'ceB', Srv6EndpointRuntime>;
  haRuntime: { ceA: Srv6HaSlotRuntime | null; ceB: Srv6HaSlotRuntime | null };
  lastHealthStatus: Srv6HealthVerdict | null;
  lastHealthSummary: string | null;
  lastHealthCheckedAt: string | null;
  lastHealthReport: Srv6TunnelHealthReport | null;
  lastTrafficSnapshot: Srv6TunnelTrafficSnapshot | null;
};

const VALID_HEALTH_VERDICTS = new Set<Srv6HealthVerdict>([
  'healthy',
  'degraded',
  'critical',
  'unknown',
]);

const VALID_HA_VERDICTS = new Set<HaLiveVerdict>([
  'healthy',
  'failover_active',
  'degraded_takeover',
  'critical',
  'unknown',
]);

const norm = (v: unknown) => String(v ?? '').trim();

export function readVrHealthStatus(rawCacheData: string | null | undefined): string | null {
  if (!rawCacheData?.trim()) return null;
  try {
    const parsed = JSON.parse(rawCacheData) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const raw = parsed.health_status ?? parsed.healthStatus;
    if (raw == null || String(raw).trim() === '') return null;
    return String(raw).trim().toUpperCase();
  } catch {
    return null;
  }
}

export function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  const text = String(value).trim();
  return text || null;
}

function parseHealthVerdict(raw: string | null | undefined): Srv6HealthVerdict | null {
  const val = norm(raw) as Srv6HealthVerdict;
  return VALID_HEALTH_VERDICTS.has(val) ? val : null;
}

function parseHaVerdict(raw: string | null | undefined): HaLiveVerdict | null {
  const val = norm(raw) as HaLiveVerdict;
  return VALID_HA_VERDICTS.has(val) ? val : null;
}

export function parseStoredSrv6HealthReport(
  raw: string | null | undefined,
): Srv6TunnelHealthReport | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Srv6TunnelHealthReport | null;
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.steps)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseStoredSrv6TrafficSnapshot(
  raw: string | null | undefined,
): Srv6TunnelTrafficSnapshot | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Srv6TunnelTrafficSnapshot | null;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.checkedAt === 'string' &&
      parsed.aToB &&
      typeof parsed.aToB === 'object' &&
      parsed.bToA &&
      typeof parsed.bToA === 'object'
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function parseStoredHaLiveReport(raw: string | null | undefined): HaGroupLiveReport | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as HaGroupLiveReport | null;
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.members)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseHaGroupPrimaryDown(rawReportJson: string | null | undefined): boolean | null {
  const report = parseStoredHaLiveReport(rawReportJson);
  if (!report) return null;
  const backup = report.members.find((m) => m.role === 'backup');
  if (
    backup &&
    backup.reachable &&
    backup.instancesReadable !== false &&
    String(backup.state || '').toUpperCase() === 'MASTER'
  ) {
    return true;
  }
  const primary = report.members.find((m) => m.role === 'primary');
  if (
    primary &&
    primary.reachable &&
    primary.instancesReadable !== false &&
    String(primary.state || '').toUpperCase() === 'MASTER'
  ) {
    return false;
  }
  return null;
}

export function parseHaGroupLastSummary(rawReportJson: string | null | undefined): string | null {
  const report = parseStoredHaLiveReport(rawReportJson);
  const text = report?.summary ? String(report.summary).trim() : '';
  return text || null;
}

type HaGroupRuntimeInput = Pick<
  IbrHaGroup,
  'id' | 'name' | 'lastLiveStatus' | 'lastLiveReportJson' | 'lastLiveCheckedAt'
> & {
  members?: Array<{ role?: string | null; vrUuid?: string | null }>;
};

export function buildCeHaRuntimeIndex(
  groups: HaGroupRuntimeInput[],
  healthStatusByVr: ReadonlyMap<string, string | null>,
): Map<string, Srv6HaSlotRuntime> {
  const index = new Map<string, Srv6HaSlotRuntime>();
  for (const g of groups || []) {
    const haGroupId = norm(g.id);
    const haGroupName = norm(g.name);
    const members = g.members || [];
    const primaryUuid = norm(members.find((m) => m.role === 'primary')?.vrUuid);
    const backupUuid = norm(members.find((m) => m.role === 'backup')?.vrUuid);
    if (!haGroupId || !primaryUuid || !backupUuid || primaryUuid === backupUuid) continue;

    const liveReport = parseStoredHaLiveReport(g.lastLiveReportJson);
    const lastLiveStatus =
      parseHaVerdict(g.lastLiveStatus) ?? parseHaVerdict(liveReport?.verdict) ?? null;
    const lastLiveSummary = parseHaGroupLastSummary(g.lastLiveReportJson);
    const lastLiveCheckedAt =
      toIsoOrNull(g.lastLiveCheckedAt) ?? toIsoOrNull(liveReport?.checkedAt) ?? null;
    const primaryDown = parseHaGroupPrimaryDown(g.lastLiveReportJson);

    index.set(primaryUuid, {
      haGroupId,
      haGroupName,
      memberRole: 'primary',
      lastLiveStatus,
      lastLiveSummary,
      lastLiveCheckedAt,
      primaryDown,
      peerVrUuid: backupUuid,
      peerHealthStatus: healthStatusByVr.get(backupUuid) ?? null,
    });
    index.set(backupUuid, {
      haGroupId,
      haGroupName,
      memberRole: 'backup',
      lastLiveStatus,
      lastLiveSummary,
      lastLiveCheckedAt,
      primaryDown,
      peerVrUuid: primaryUuid,
      peerHealthStatus: healthStatusByVr.get(primaryUuid) ?? null,
    });
  }
  return index;
}

export type Srv6TunnelSnapshotInput = Pick<
  SRv6Tunnel,
  | 'peA'
  | 'peB'
  | 'ceA'
  | 'ceB'
  | 'lastHealthStatus'
  | 'lastHealthReportJson'
  | 'lastHealthCheckedAt'
  | 'lastTrafficSnapshotJson'
>;

export function buildSrv6TunnelRuntimeProjection(
  tunnel: Srv6TunnelSnapshotInput,
  healthStatusByVr: ReadonlyMap<string, string | null>,
  haByVrUuid: ReadonlyMap<string, Srv6HaSlotRuntime>,
): Srv6TunnelRuntimeProjection {
  const peA = norm(tunnel.peA);
  const peB = norm(tunnel.peB);
  const ceA = norm(tunnel.ceA);
  const ceB = norm(tunnel.ceB);
  const lastHealthReport = parseStoredSrv6HealthReport(tunnel.lastHealthReportJson);
  const lastHealthStatus =
    parseHealthVerdict(tunnel.lastHealthStatus) ??
    parseHealthVerdict(lastHealthReport?.verdict) ??
    null;
  const lastHealthSummary = lastHealthReport?.summary ? String(lastHealthReport.summary) : null;
  const lastHealthCheckedAt =
    toIsoOrNull(tunnel.lastHealthCheckedAt) ?? toIsoOrNull(lastHealthReport?.checkedAt) ?? null;
  const lastTrafficSnapshot = parseStoredSrv6TrafficSnapshot(tunnel.lastTrafficSnapshotJson);

  return {
    endpointRuntime: {
      peA: { healthStatus: peA ? healthStatusByVr.get(peA) ?? null : null },
      peB: { healthStatus: peB ? healthStatusByVr.get(peB) ?? null : null },
      ceA: { healthStatus: ceA ? healthStatusByVr.get(ceA) ?? null : null },
      ceB: { healthStatus: ceB ? healthStatusByVr.get(ceB) ?? null : null },
    },
    haRuntime: {
      ceA: ceA ? haByVrUuid.get(ceA) ?? null : null,
      ceB: ceB ? haByVrUuid.get(ceB) ?? null : null,
    },
    lastHealthStatus,
    lastHealthSummary,
    lastHealthCheckedAt,
    lastHealthReport,
    lastTrafficSnapshot,
  };
}

export type Srv6HealthClearComparable = Pick<
  SRv6Tunnel,
  | 'peA'
  | 'peB'
  | 'ceA'
  | 'ceB'
  | 'tunnelTopology'
  | 'hubPeSlot'
  | 'hubVrfMode'
  | 'injectedDelta'
  | 'endpointFingerprint'
  | 'hubBindings'
>;

function stableJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}

/** 仅当端点、拓扑角色或下发策略指纹实际发生变化时清空历史巡检/流量快照；纯改名返回 false。 */
export function shouldClearSrv6HealthOnUpdate(
  prev: Srv6HealthClearComparable,
  next: Srv6HealthClearComparable,
): boolean {
  if (
    norm(prev.peA) !== norm(next.peA) ||
    norm(prev.peB) !== norm(next.peB) ||
    norm(prev.ceA) !== norm(next.ceA) ||
    norm(prev.ceB) !== norm(next.ceB) ||
    norm(prev.tunnelTopology) !== norm(next.tunnelTopology) ||
    norm(prev.hubPeSlot) !== norm(next.hubPeSlot) ||
    norm(prev.hubVrfMode) !== norm(next.hubVrfMode)
  ) {
    return true;
  }
  return (
    stableJson(prev.injectedDelta) !== stableJson(next.injectedDelta) ||
    stableJson(prev.endpointFingerprint) !== stableJson(next.endpointFingerprint) ||
    stableJson(prev.hubBindings) !== stableJson(next.hubBindings)
  );
}
