import type {
  Srv6HaSlotRuntime,
  Srv6HealthVerdict,
  Srv6TrafficDirectionSnapshot,
  Srv6TunnelHealthReport,
  Srv6TunnelTrafficSnapshot,
} from '../../../../services/api';
import { TRAFFIC_TIP } from './lib/topology/runtimeTraffic';

export type CeHaDisplayKind =
  | 'taking_over'
  | 'failed_over'
  | 'solo_primary'
  | 'switched_active'
  | 'switched_standby'
  | 'critical'
  | 'none';

export type CeHaDisplayMeta = {
  kind: CeHaDisplayKind;
  tagText: string;
  tagColor?: string;
  tipLines: string[];
};

export type Srv6RuntimeColumnMeta = {
  label: string;
  color?: string;
  extraTip?: string;
};

export function inferSrv6HealthVerdict(
  report?: Pick<Srv6TunnelHealthReport, 'verdict' | 'steps'> | null,
): Srv6HealthVerdict {
  if (!report) return 'unknown';
  if (report.verdict) return report.verdict;
  const steps = Array.isArray(report.steps) ? report.steps : [];
  if (steps.some((s) => s.status === 'fail')) return 'critical';
  if (steps.some((s) => s.status === 'warn')) return 'degraded';
  if (steps.length > 0) return 'healthy';
  return 'unknown';
}

export function evaluateCeHaDisplay(ha: Srv6HaSlotRuntime | null | undefined): CeHaDisplayMeta | null {
  if (!ha || !ha.haGroupName) return null;
  const roleLabel = ha.memberRole === 'primary' ? '意图主' : '意图备';
  const peerStatus = String(ha.peerHealthStatus || '').toUpperCase();
  const peerNote = peerStatus === 'OFFLINE' ? '对端 HA 成员当前 OFFLINE' : '';
  const checkedNote = ha.lastLiveCheckedAt
    ? `HA 最近巡检于 ${new Date(ha.lastLiveCheckedAt).toLocaleString()}`
    : '';
  const commonTips = [
    `HA 组：${ha.haGroupName}（本端角色：${roleLabel}）`,
    ha.lastLiveSummary ? `HA 巡检结论：${ha.lastLiveSummary}` : '',
    peerNote,
    checkedNote,
    '点击跳转至 HA 组列表。',
  ];

  if (ha.lastLiveStatus === 'degraded_takeover') {
    if (ha.primaryDown === true) {
      if (ha.memberRole === 'backup') {
        return {
          kind: 'taking_over',
          tagText: `${ha.haGroupName} · 接管中`,
          tagColor: 'orange',
          tipLines: [
            ...commonTips.slice(0, 2),
            '主节点故障/离线，本备端正在接管业务流量（无冗余）',
            ...commonTips.slice(2),
          ].filter(Boolean),
        };
      }
      return {
        kind: 'failed_over',
        tagText: `${ha.haGroupName} · 备接管`,
        tagColor: 'orange',
        tipLines: [
          ...commonTips.slice(0, 2),
          peerStatus === 'OFFLINE'
            ? '本主端异常且对端备机当前离线'
            : '主节点异常，业务已由 HA 备端隧道接管',
          ...commonTips.slice(2),
        ].filter(Boolean),
      };
    }
    if (ha.primaryDown === false) {
      if (ha.memberRole === 'primary') {
        return {
          kind: 'solo_primary',
          tagText: `${ha.haGroupName} · 单机`,
          tagColor: 'orange',
          tipLines: [
            ...commonTips.slice(0, 2),
            '备节点异常/离线，当前仅主节点单机运行（无冗余）',
            ...commonTips.slice(2),
          ].filter(Boolean),
        };
      }
      return {
        kind: 'failed_over',
        tagText: `${ha.haGroupName} · 降级`,
        tagColor: 'orange',
        tipLines: [...commonTips].filter(Boolean),
      };
    }
    return {
      kind: 'failed_over',
      tagText: `${ha.haGroupName} · 降级`,
      tagColor: 'orange',
      tipLines: [...commonTips].filter(Boolean),
    };
  }

  if (ha.lastLiveStatus === 'failover_active') {
    if (ha.memberRole === 'backup') {
      return {
        kind: 'switched_active',
        tagText: `${ha.haGroupName} · 主用`,
        tagColor: 'gold',
        tipLines: [
          ...commonTips.slice(0, 2),
          '双机均在线，已主备切换至本备端承载（冗余正常）',
          ...commonTips.slice(2),
        ].filter(Boolean),
      };
    }
    return {
      kind: 'switched_standby',
      tagText: `${ha.haGroupName} · 已切换`,
      tagColor: 'gold',
      tipLines: [
        ...commonTips.slice(0, 2),
        '双机均在线，已切换至对端备机承载（冗余正常）',
        ...commonTips.slice(2),
      ].filter(Boolean),
    };
  }

  if (ha.lastLiveStatus === 'critical') {
    return {
      kind: 'critical',
      tagText: `${ha.haGroupName} · 异常`,
      tagColor: 'red',
      tipLines: [...commonTips].filter(Boolean),
    };
  }

  if (peerStatus === 'OFFLINE') {
    return {
      kind: 'none',
      tagText: `${ha.haGroupName} · 对端离线`,
      tagColor: 'orange',
      tipLines: [...commonTips].filter(Boolean),
    };
  }

  return {
    kind: 'none',
    tagText: ha.haGroupName,
    tipLines: [...commonTips].filter(Boolean),
  };
}

export function getSrv6RuntimeColumnMeta(input: {
  status?: Srv6HealthVerdict | null;
  hasOfflineEndpoint: boolean;
  haA?: Srv6HaSlotRuntime | null;
  haB?: Srv6HaSlotRuntime | null;
}): Srv6RuntimeColumnMeta {
  const dispA = evaluateCeHaDisplay(input.haA);
  const dispB = evaluateCeHaDisplay(input.haB);
  const displays = [dispA, dispB].filter((d): d is CeHaDisplayMeta => Boolean(d));
  const isTakingOver = displays.some((d) => d.kind === 'taking_over');
  const isSoloPrimary = displays.some((d) => d.kind === 'solo_primary');
  const isSwitchedActive = displays.some((d) => d.kind === 'switched_active');
  const haContextTip = isTakingOver
    ? '关联 HA 组原主离线，本隧道备 CE 正在降级接管（无冗余，详见 CE 列 HA 标签）。'
    : isSoloPrimary
      ? '关联 HA 组备节点异常，本隧道主 CE 当前单机运行（无冗余）。'
      : isSwitchedActive
        ? '关联 HA 组双机在线，已切换至本隧道备 CE 承载（冗余正常）。'
        : undefined;
  const coveredByHealthyPeer = [input.haA, input.haB].some((slot, idx) => {
    const disp = idx === 0 ? dispA : dispB;
    return (
      disp?.kind === 'failed_over' &&
      String(slot?.peerHealthStatus || '').toUpperCase() !== 'OFFLINE'
    );
  });

  const status = input.status;
  if (!status || status === 'unknown') {
    if (input.hasOfflineEndpoint) {
      return { label: '未巡检 · 端点离线', color: 'orange', extraTip: haContextTip };
    }
    return { label: '未巡检', extraTip: haContextTip };
  }
  if (status === 'critical') {
    return {
      label: '故障',
      color: 'red',
      extraTip: coveredByHealthyPeer
        ? '关联 HA 备端在线，业务已由 HA 备端隧道承接（本条主路径已断开）。'
        : haContextTip,
    };
  }
  if (status === 'degraded') {
    return { label: '降级', color: 'orange', extraTip: haContextTip };
  }
  if (input.hasOfflineEndpoint) {
    return { label: '健康 · 端点离线', color: 'orange', extraTip: haContextTip };
  }
  return { label: '健康', color: 'green', extraTip: haContextTip };
}

export function formatBytes(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

export function formatTrafficDirectionSnapshot(
  dir?: Srv6TrafficDirectionSnapshot | null,
): string {
  if (!dir) return '未知';
  if (dir.state === 'not_effective') return '未生效';
  if (dir.state === 'unknown') return '未知';
  const hasTotal = Boolean(dir.goodTotal);
  const base = hasTotal ? formatBytes(dir.goodTotal?.bytes) : '0 B';
  if (dir.state === 'hub_aggregate') return `${base}（共用）`;
  return base;
}

export function formatTrafficSnapshotLines(
  snap?: Srv6TunnelTrafficSnapshot | null,
): { aToB: string; bToA: string; tooltip: string } | null {
  if (!snap) return null;
  const aToBText = formatTrafficDirectionSnapshot(snap.aToB);
  const bToAText = formatTrafficDirectionSnapshot(snap.bToA);
  const srcLabel = snap.source === 'topology' ? '隧道拓扑' : '健康巡检';
  const formatDetail = (prefix: string, d?: Srv6TrafficDirectionSnapshot | null): string => {
    if (!d) return `${prefix}：未知`;
    const parts = [`${prefix}：${formatTrafficDirectionSnapshot(d)}`];
    if (d.goodTotal) parts.push(`${d.goodTotal.packets} pkt`);
    if (d.localsid) parts.push(`localsid ${d.localsid}`);
    return parts.join(' · ');
  };
  const tooltip = [
    formatDetail('A→B 累计入向', snap.aToB),
    formatDetail('B→A 累计入向', snap.bToA),
    `采集于 ${new Date(snap.checkedAt).toLocaleString()}（来源：${srcLabel}）`,
    '此处展示累计入向解封装字节数（非瞬时速率）。点击跳转到「隧道拓扑」查看实时速率（bps / pps）。',
    TRAFFIC_TIP,
  ].join('\n');
  return {
    aToB: `A→B ${aToBText}`,
    bToA: `B→A ${bToAText}`,
    tooltip,
  };
}
