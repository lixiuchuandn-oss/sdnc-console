import type {
  Srv6HealthVerdict,
  Srv6TrafficDirectionSnapshot,
  Srv6TunnelHealthReport,
  Srv6TunnelTrafficSnapshot,
} from '../../../../services/api';
import { TRAFFIC_TIP } from './lib/topology/runtimeTraffic';

export type Srv6RuntimeColumnMeta = {
  label: string;
  color?: string;
};

const RAW_DIAG_RE =
  /Command failed:|\/rhos\/bin\/|clib_socket_init|cli\.sock|konfd\.socket|Usage:\s*sed\b|GNU sed|ping statistics|\bOutput:\s*/i;

export function formatSrv6DisplayText(
  raw: string | null | undefined,
  maxLen = 200,
): string {
  const compact = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  if (RAW_DIAG_RE.test(compact)) {
    return '设备探测异常，请重新巡检或查看服务端日志';
  }
  return compact.length > maxLen ? `${compact.slice(0, Math.max(1, maxLen - 1))}…` : compact;
}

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

export function getSrv6RuntimeColumnMeta(input: {
  status?: Srv6HealthVerdict | null;
  hasOfflineEndpoint: boolean;
}): Srv6RuntimeColumnMeta {
  const status = input.status;
  if (!status || status === 'unknown') {
    if (input.hasOfflineEndpoint) {
      return { label: '未巡检 · 端点离线', color: 'orange' };
    }
    return { label: '未巡检' };
  }
  if (status === 'critical') {
    return { label: '故障', color: 'red' };
  }
  if (status === 'degraded') {
    return { label: '降级', color: 'orange' };
  }
  if (input.hasOfflineEndpoint) {
    return { label: '健康 · 端点离线', color: 'orange' };
  }
  return { label: '健康', color: 'green' };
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
