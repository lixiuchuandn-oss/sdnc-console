import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Modal, Progress, Tag, Tooltip, message } from 'antd';
import {
  BranchesOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  ClusterOutlined,
  ExclamationCircleFilled,
  LoadingOutlined,
  NodeIndexOutlined,
  RadarChartOutlined,
} from '@ant-design/icons';
import type {
  Srv6EndpointRuntime,
  Srv6HaSlotRuntime,
  Srv6HealthVerdict,
  Srv6TunnelHealthReport,
  Srv6TunnelTrafficSnapshot,
} from '../../../../services/api';
import {
  formatHaLiveStepSummary,
  formatIbrNameWithUuid,
  isHaLiveSnapshotStale,
  pickEffectiveIbrName,
} from '../ha-groups/haGroupLiveFormat';
import {
  evaluateCeHaDisplay,
  formatTrafficSnapshotLines,
  inferSrv6HealthVerdict,
} from './srv6LiveFormat';
import './Srv6HealthCheckModal.css';

export type Srv6HealthUiStatus = 'wait' | 'process' | 'finish' | 'warn' | 'error' | 'skip';

export type Srv6HealthUiStep = {
  key: string;
  title: string;
  status: Srv6HealthUiStatus;
  description?: string;
};

type TunnelLite = {
  id: string;
  name: string;
  peA: string;
  peB: string;
  ceA: string;
  ceB: string;
  status: string;
  tunnelTopology?: 'S' | 'H' | null;
  lastHealthStatus?: Srv6HealthVerdict | null;
  lastHealthSummary?: string | null;
  lastHealthCheckedAt?: string | null;
  lastHealthReport?: Srv6TunnelHealthReport | null;
  lastTrafficSnapshot?: Srv6TunnelTrafficSnapshot | null;
  endpointRuntime?: Partial<Record<'peA' | 'peB' | 'ceA' | 'ceB', Srv6EndpointRuntime>>;
  haRuntime?: { ceA?: Srv6HaSlotRuntime | null; ceB?: Srv6HaSlotRuntime | null };
};

type Props = {
  open: boolean;
  tunnel: TunnelLite | null;
  vrLabel: (uuid?: string | null) => string;
  onClose: () => void;
  onReportUpdated?: (tunnelId: string, report: Srv6TunnelHealthReport) => void;
};

const INITIAL_STEPS: Srv6HealthUiStep[] = [
  { key: 'bgp', title: 'BGP 公网邻居', status: 'wait', description: '' },
  { key: 'privateBgp', title: 'BGP 私网邻居', status: 'wait', description: '' },
  { key: 'dataplane', title: 'SRv6 数据面', status: 'wait', description: '' },
  { key: 'ceReach', title: 'CE A → CE B 可达性', status: 'wait', description: '' },
];

const STEP_HINT: Record<string, string> = {
  bgp: '读取 PE 设备 BGP summary，校验公网邻居 Established',
  privateBgp: '校验 PE–CE / CE–PE 私网邻居会话状态',
  dataplane: '核对 PE 侧 SID / IPv6 路由是否按档案存在',
  ceReach: 'CE 双向 Ping（clish do ping，双方 LAN IPv4）',
};

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stepIcon(key: string) {
  switch (key) {
    case 'bgp':
      return <ClusterOutlined />;
    case 'privateBgp':
      return <NodeIndexOutlined />;
    case 'dataplane':
      return <BranchesOutlined />;
    case 'ceReach':
      return <RadarChartOutlined />;
    default:
      return <ClusterOutlined />;
  }
}

function statusLabel(status: Srv6HealthUiStatus): string {
  if (status === 'finish') return '通过';
  if (status === 'warn') return '警告';
  if (status === 'error') return '未通过';
  if (status === 'process') return '检查中';
  if (status === 'skip') return '跳过';
  return '待检';
}

function mapReportToUiSteps(nextReport: Srv6TunnelHealthReport): Srv6HealthUiStep[] {
  return INITIAL_STEPS.map((base) => {
    const step = nextReport.steps.find((s) => s.key === base.key);
    if (!step) return { ...base, status: 'wait', description: '无结果' };
    if (step.status === 'pass') return { ...base, status: 'finish', description: step.message };
    if (step.status === 'warn') return { ...base, status: 'warn', description: step.message };
    if (step.status === 'fail') return { ...base, status: 'error', description: step.message };
    return { ...base, status: 'skip', description: step.message };
  });
}

export const Srv6HealthCheckModal: React.FC<Props> = ({
  open,
  tunnel,
  vrLabel,
  onClose,
  onReportUpdated,
}) => {
  const [steps, setSteps] = useState<Srv6HealthUiStep[]>(INITIAL_STEPS);
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<Srv6TunnelHealthReport | null>(null);
  const runSeq = useRef(0);
  const tunnelRef = useRef(tunnel);
  tunnelRef.current = tunnel;
  const onReportUpdatedRef = useRef(onReportUpdated);
  onReportUpdatedRef.current = onReportUpdated;

  useEffect(() => {
    if (!open) return;
    runSeq.current += 1;
    setRunning(false);
    const current = tunnelRef.current;
    const saved = current?.lastHealthReport ?? null;
    if (saved && Array.isArray(saved.steps) && saved.steps.length > 0) {
      setReport(saved);
      setSteps(mapReportToUiSteps(saved));
    } else {
      setReport(null);
      setSteps(INITIAL_STEPS);
    }
  }, [open, tunnel?.id]);

  const passCount = steps.filter((s) => s.status === 'finish').length;
  const warnCount = steps.filter((s) => s.status === 'warn').length;
  const skipCount = steps.filter((s) => s.status === 'skip').length;
  const failCount = steps.filter((s) => s.status === 'error').length;
  const doneCount = passCount + warnCount + skipCount + failCount;
  const done = Boolean(report) && !running;
  const total = steps.length;

  const verdict = useMemo(
    () => (done && report ? inferSrv6HealthVerdict(report) : null),
    [done, report],
  );
  const haAlertContexts = useMemo(() => {
    const out: Array<{ slot: 'CE-A' | 'CE-B'; ha: Srv6HaSlotRuntime }> = [];
    if (tunnel?.haRuntime?.ceA) out.push({ slot: 'CE-A', ha: tunnel.haRuntime.ceA });
    if (tunnel?.haRuntime?.ceB) out.push({ slot: 'CE-B', ha: tunnel.haRuntime.ceB });
    return out.filter((item) => {
      const s = item.ha.lastLiveStatus;
      return s === 'degraded_takeover' || s === 'failover_active' || s === 'critical';
    });
  }, [tunnel?.haRuntime]);

  const scoreTone = useMemo(() => {
    if (running) return 'is-run';
    if (!done) return 'is-idle';
    if (verdict === 'critical' || failCount > 0) return 'is-bad';
    if (verdict === 'degraded' || warnCount > 0) return 'is-warn';
    return 'is-ok';
  }, [running, done, verdict, failCount, warnCount]);

  const scoreValue = useMemo(() => {
    if (running) return '…';
    if (!done) return '—';
    if (verdict === 'critical' || failCount > 0) return '异常';
    if (verdict === 'degraded' || warnCount > 0) return '降级';
    return '正常';
  }, [running, done, verdict, failCount, warnCount]);

  const scoreCaption = useMemo(() => {
    if (running) return '巡检中';
    if (!done) return '未开始';
    if (verdict === 'critical' || failCount > 0) return `${failCount} 项未通过`;
    if (verdict === 'degraded' || warnCount > 0) return `${warnCount} 项降级`;
    return skipCount > 0 ? `${passCount} 项通过` : '全部通过';
  }, [running, done, verdict, failCount, warnCount, skipCount, passCount]);

  const progressPercent = useMemo(() => {
    if (running) return undefined;
    if (!done) return 0;
    return Math.round((doneCount / Math.max(total, 1)) * 100);
  }, [running, done, doneCount, total]);

  const startHealthCheck = async () => {
    if (!tunnel?.id) return;
    const tunnelId = tunnel.id;
    const seq = ++runSeq.current;
    setRunning(true);
    setReport(null);
    setSteps(INITIAL_STEPS.map((s) => ({ ...s, status: 'wait', description: '' })));

    try {
      // 先逐项进入「检查中」，形成分诊节奏；结果仍一次从后端返回
      for (let i = 0; i < INITIAL_STEPS.length; i += 1) {
        if (runSeq.current !== seq) return;
        setSteps((prev) =>
          prev.map((s, idx) =>
            idx === i
              ? { ...s, status: 'process', description: '正在探测设备…' }
              : idx < i
                ? s
                : { ...s, status: 'wait', description: '' },
          ),
        );
        await sleep(160);
      }

      const { fetchSrv6TunnelHealth } = await import('../../../../services/api');
      const nextReport = await fetchSrv6TunnelHealth(tunnelId);
      onReportUpdatedRef.current?.(tunnelId, nextReport);
      if (runSeq.current !== seq) return;
      setReport(nextReport);

      const mapped = mapReportToUiSteps(nextReport);

      // 逐项揭晓结果
      for (let i = 0; i < mapped.length; i += 1) {
        if (runSeq.current !== seq) return;
        setSteps((prev) =>
          prev.map((s, idx) => {
            if (idx < i) return mapped[idx]!;
            if (idx === i) return mapped[i]!;
            return { ...s, status: 'process', description: '正在汇总…' };
          }),
        );
        await sleep(220);
      }
      if (runSeq.current !== seq) return;
      setSteps(mapped);

      const failed = nextReport.steps.filter((s) => s.status === 'fail').length;
      const warned = nextReport.steps.filter((s) => s.status === 'warn').length;
      const skipped = nextReport.steps.filter((s) => s.status === 'skip').length;
      const passed = nextReport.steps.filter((s) => s.status === 'pass').length;
      if (failed) message.warning(`巡检完成：${failed} 项未通过`);
      else if (warned) message.warning(`巡检完成：${warned} 项存在降级提示`);
      else if (skipped) message.success(`巡检完成：${passed} 项通过，${skipped} 项跳过`);
      else message.success('巡检完成：全部通过');
    } catch (e: any) {
      if (runSeq.current !== seq) return;
      const errMsg = e?.message || '巡检请求失败';
      message.error(`巡检失败：${errMsg}`);
      setSteps(INITIAL_STEPS.map((s) => ({ ...s, status: 'error', description: errMsg })));
    } finally {
      if (runSeq.current === seq) setRunning(false);
    }
  };

  const reset = () => {
    runSeq.current += 1;
    setRunning(false);
    setReport(null);
    setSteps(INITIAL_STEPS);
  };

  // 业务路径顺序：CE-A → PE-A → PE-B → CE-B
  const endpoints: Array<{ role: string; slot: 'ceA' | 'peA' | 'peB' | 'ceB'; uuid?: string }> = [
    { role: 'CE-A', slot: 'ceA', uuid: tunnel?.ceA },
    { role: 'PE-A', slot: 'peA', uuid: tunnel?.peA },
    { role: 'PE-B', slot: 'peB', uuid: tunnel?.peB },
    { role: 'CE-B', slot: 'ceB', uuid: tunnel?.ceB },
  ];

  const lifecycleText =
    tunnel?.status === 'available'
      ? '可用'
      : tunnel?.status === 'degraded'
        ? '已降级'
        : tunnel?.status === 'error'
          ? '异常'
          : tunnel?.status === 'deploying'
            ? '下发中'
            : tunnel?.status || '创建中';

  const isStale = Boolean(done && report?.checkedAt && isHaLiveSnapshotStale(report.checkedAt));
  const summaryText = report?.summary || '';
  const hasWarnTone =
    done &&
    failCount === 0 &&
    (warnCount > 0 || verdict === 'degraded');
  const activeTraffic = report?.trafficSnapshot ?? tunnel?.lastTrafficSnapshot ?? null;
  const trafficLines = formatTrafficSnapshotLines(activeTraffic);

  return (
    <Modal
      open={open}
      onCancel={() => {
        runSeq.current += 1;
        onClose();
      }}
      footer={null}
      destroyOnHidden
      width={760}
      centered
      className="srv6-health-modal"
      closable
      title={null}
    >
      <div className="srv6-health-shell">
        <header className="srv6-health-hero">
          <div className="srv6-health-hero-top">
            <div>
              <p className="srv6-health-kicker">运行时诊断</p>
              <h3 className="srv6-health-title">隧道健康巡检</h3>
              <p className="srv6-health-subtitle">
                {tunnel?.name || '—'}
                <span style={{ margin: '0 8px', color: '#c9cdd4' }}>·</span>
                运行时探测：BGP · SRv6 数据面 · CE LAN 互通
              </p>
            </div>
            <div className={`srv6-health-score ${scoreTone}`} aria-live="polite">
              <div className={`srv6-health-score-value${done ? ' is-text' : ''}`}>{scoreValue}</div>
              <div className="srv6-health-score-label">{scoreCaption}</div>
            </div>
          </div>
          <div className="srv6-health-meta">
            <span className="srv6-health-chip">
              拓扑 <strong>{tunnel?.tunnelTopology === 'H' ? 'Spoke – Hub' : '点对点'}</strong>
            </span>
            <span className="srv6-health-chip">
              生命周期 <strong>{lifecycleText}</strong>
            </span>
            {report?.checkedAt ? (
              <span className="srv6-health-chip">
                最近检查 <strong>{new Date(report.checkedAt).toLocaleString()}</strong>
              </span>
            ) : null}
            {isStale ? (
              <span className="srv6-health-chip is-warn">历史快照 · 建议重新巡检</span>
            ) : null}
          </div>
        </header>

        <div className="srv6-health-body">
          {done && report && summaryText ? (
            <div className={`srv6-health-banner ${scoreTone}`}>
              <div className="srv6-health-banner-title">
                {verdict === 'critical'
                  ? '存在严重异常'
                  : verdict === 'degraded'
                    ? '运行态降级'
                    : '隧道运行状态正常'}
              </div>
              <div className="srv6-health-banner-desc">{summaryText}</div>
            </div>
          ) : null}

          {haAlertContexts.length > 0 ? (
            <div className="srv6-health-ha-note">
              <ExclamationCircleFilled style={{ marginTop: 2, flex: '0 0 auto' }} />
              <div>
                {haAlertContexts.map(({ slot, ha }) => {
                  const disp = evaluateCeHaDisplay(ha);
                  return (
                    <div key={slot}>
                      <strong>{slot} HA 上下文：</strong>
                      {disp?.tagText || ha.haGroupName}
                      {ha.lastLiveSummary ? ` — ${ha.lastLiveSummary}` : ''}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          <p className="srv6-health-section-label">端点</p>
          <div className="srv6-health-endpoints">
            {endpoints.map((ep) => {
              const uuid = String(ep.uuid || '').trim();
              const reportEp = report?.endpoints.find((item) => item.slot === ep.slot);
              const labelFromCatalog = uuid ? vrLabel(uuid) : '';
              const cleanName = pickEffectiveIbrName(reportEp?.vrName, labelFromCatalog, uuid);
              const displayTitle = formatIbrNameWithUuid(cleanName, uuid);
              const rt = tunnel?.endpointRuntime?.[ep.slot];
              const isOffline = String(rt?.healthStatus || '').toUpperCase() === 'OFFLINE';
              const ceHa =
                ep.slot === 'ceA'
                  ? tunnel?.haRuntime?.ceA
                  : ep.slot === 'ceB'
                    ? tunnel?.haRuntime?.ceB
                    : null;
              const ceHaDisp = ceHa ? evaluateCeHaDisplay(ceHa) : null;
              const haWarn = ceHaDisp && ceHaDisp.kind !== 'none';
              return (
                <div
                  key={ep.role}
                  className={`srv6-health-endpoint${isOffline ? ' is-down' : haWarn ? ' is-warn' : ''}`}
                  title={displayTitle}
                >
                  <div className="srv6-health-endpoint-head">
                    <span className="srv6-health-endpoint-role">{ep.role}</span>
                    <span className="srv6-health-endpoint-tags">
                      {isOffline ? (
                        <Tag
                          color="error"
                          style={{ marginInlineEnd: 0, fontSize: 10, lineHeight: '15px', padding: '0 4px' }}
                        >
                          OFFLINE
                        </Tag>
                      ) : null}
                      {ceHaDisp ? (
                        <Tag
                          color={ceHaDisp.tagColor}
                          style={{ marginInlineEnd: 0, fontSize: 10, lineHeight: '15px', padding: '0 4px' }}
                        >
                          {ceHaDisp.tagText}
                        </Tag>
                      ) : null}
                    </span>
                  </div>
                  <div className="srv6-health-endpoint-name">{cleanName || uuid || '—'}</div>
                  {cleanName && uuid ? (
                    <div className="srv6-health-endpoint-uuid">{uuid}</div>
                  ) : null}
                </div>
              );
            })}
          </div>

          <div className="srv6-health-section-head">
            <p className="srv6-health-section-label">检查项</p>
            {done ? (
              <span className="srv6-health-section-stats">
                {formatHaLiveStepSummary({
                  pass: passCount,
                  warn: warnCount,
                  fail: failCount,
                  skip: skipCount,
                })}
              </span>
            ) : null}
          </div>
          <div className="srv6-health-progress-wrap">
            <Progress
              percent={running ? 92 : progressPercent}
              status={
                running
                  ? 'active'
                  : failCount > 0
                    ? 'exception'
                    : hasWarnTone
                      ? 'normal'
                      : done
                        ? 'success'
                        : 'normal'
              }
              showInfo={!running}
              strokeColor={
                failCount > 0 && done
                  ? '#f53f3f'
                  : hasWarnTone
                    ? '#ff7d00'
                    : done
                      ? '#00b42a'
                      : { from: '#69b1ff', to: '#1677ff' }
              }
              trailColor="#eef2f8"
              size="small"
            />
          </div>

          <div className="srv6-health-checks">
            {steps.map((s) => {
              const desc =
                s.description ||
                (s.status === 'wait' ? STEP_HINT[s.key] || '等待开始' : '');
              const placeholder = !s.description && s.status === 'wait';
              return (
                <div key={s.key} className={`srv6-health-check is-${s.status}`}>
                  <div className="srv6-health-check-icon" aria-hidden>
                    {s.status === 'process' ? (
                      <LoadingOutlined spin />
                    ) : s.status === 'finish' ? (
                      <CheckCircleFilled />
                    ) : s.status === 'warn' ? (
                      <ExclamationCircleFilled />
                    ) : s.status === 'error' ? (
                      <CloseCircleFilled />
                    ) : (
                      stepIcon(s.key)
                    )}
                  </div>
                  <div>
                    <p className="srv6-health-check-title">{s.title}</p>
                    <p className={`srv6-health-check-desc${placeholder ? ' is-placeholder' : ''}`}>
                      {desc}
                    </p>
                  </div>
                  <span className={`srv6-health-status is-${s.status}`}>{statusLabel(s.status)}</span>
                </div>
              );
            })}
          </div>

          {trafficLines ? (
            <Tooltip title={<span style={{ whiteSpace: 'pre-line' }}>{trafficLines.tooltip}</span>}>
              <div className="srv6-health-traffic">
                <span>参考流量（累计入向解封装）：</span>
                <strong>
                  {trafficLines.aToB} · {trafficLines.bToA}
                </strong>
              </div>
            </Tooltip>
          ) : null}
        </div>

        <footer className="srv6-health-footer">
          <div className="srv6-health-footer-hint">
            需四端已上报管理口 IP。CE 互通经设备 local-web 调 clish「do ping」，非整机操作系统 ping。
          </div>
          <div className="srv6-health-footer-actions">
            <Button onClick={onClose}>关闭</Button>
            <Button disabled={running} onClick={reset}>
              重置
            </Button>
            <Button type="primary" loading={running} onClick={() => void startHealthCheck()}>
              {done || failCount || warnCount || passCount || skipCount ? '重新巡检' : '开始巡检'}
            </Button>
          </div>
        </footer>
      </div>
    </Modal>
  );
};

export default Srv6HealthCheckModal;
