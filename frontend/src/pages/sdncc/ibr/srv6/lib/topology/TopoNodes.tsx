/**
 * SRv6 架构拓扑：节点组件 + Srv6Topology → react-flow elements 转换。
 */
import React, { memo } from 'react';
import { Handle, Position, type Edge, type Node, type NodeProps } from 'react-flow-renderer';
import { abbrIfName, type Srv6Topology, type TopoNode } from './buildTopology';
import { layoutTopology, pickLayout, type LayoutKind } from './layout';
import TunnelEdge, { type TunnelEdgeData } from './TunnelEdge';
import {
  OFFLINE_STROKE,
  RUNTIME_LABEL,
  STATUS_COLOR,
  STATUS_LABEL,
  attachOffline,
  isStopped,
  runtimeOf,
  tunnelPeOffline,
  tunnelStatus,
  type ConfigStatus,
  type RuntimeStatus,
  type VrStatus,
} from './status';
import {
  attachEdgeSubLabel,
  attachKey,
  attachStroke,
  directionText,
  hasBadTraffic,
  runtimeStroke,
  trafficSubLabel,
  vbrasText,
  vrrpText,
  type AttachRuntime,
  type NodeRuntime,
  type TunnelRuntime,
} from './runtimeTraffic';
import type { Srv6DirectionTraffic, Srv6VbrasState, Srv6VrrpRole } from '../../../../../../services/api';

export const isVerticalHubLayout = (kind: LayoutKind): boolean =>
  kind === 'tiered' || kind === 'grid' || kind === 'multihub';

export type PeNodeData = {
  role: TopoNode['role'];
  name: string;
  uuid: string;
  tunnelCount: number;
  focus: boolean;
  status: ConfigStatus;
  runtime: RuntimeStatus;
  dim?: boolean;
  /** 公网口：接口缩写 → 挂载隧道数（仅 Hub 显示计数） */
  wanPorts?: Array<{ ifName: string; fullName: string; count?: number; focus: boolean }>;
  /** PE 私网接入口 */
  lanPorts?: Array<{ ifName: string; fullName: string; focus: boolean }>;
  /** 点对点左侧 PE（CE 在左、隧道在右）优先展示 LAN 再 WAN，使接口与连线方向一致 */
  lanFirst?: boolean;
  /** 端口栏布局：bottom=原底部横排（p2p/radial）；vertical-*=上下分层按互联方向拆分 */
  portLayout?: 'bottom' | 'vertical-lan-top' | 'vertical-wan-top';
  vbras?: Srv6VbrasState;
  vrrpRole?: Srv6VrrpRole;
  hubInbound?: Srv6DirectionTraffic;
};

export type CeNodeData = {
  name: string;
  uuid: string;
  focus: boolean;
  shared: number;
  status: ConfigStatus;
  runtime: RuntimeStatus;
  dim?: boolean;
  /** CE 面向 PE 的互联口 */
  wanPorts?: Array<{ ifName: string; fullName: string; focus: boolean }>;
  portPosition?: 'top' | 'bottom';
  vbras?: Srv6VbrasState;
  vrrpRole?: Srv6VrrpRole;
};

/** 节点锚点：Hub 环形用中心 c；点对点用左右边界 l / r；上下分层 Hub 用上下边界 t / b */
const NodeAnchors: React.FC = () => (
  <>
    <Handle type="source" id="c" position={Position.Top} className="srv6-arch-handle srv6-topo-center-handle" />
    <Handle type="target" id="c" position={Position.Top} className="srv6-arch-handle srv6-topo-center-handle" />
    <Handle type="source" id="t" position={Position.Top} className="srv6-arch-handle" />
    <Handle type="target" id="t" position={Position.Top} className="srv6-arch-handle" />
    <Handle type="source" id="b" position={Position.Bottom} className="srv6-arch-handle" />
    <Handle type="target" id="b" position={Position.Bottom} className="srv6-arch-handle" />
    <Handle type="source" id="l" position={Position.Left} className="srv6-arch-handle" />
    <Handle type="target" id="l" position={Position.Left} className="srv6-arch-handle" />
    <Handle type="source" id="r" position={Position.Right} className="srv6-arch-handle" />
    <Handle type="target" id="r" position={Position.Right} className="srv6-arch-handle" />
  </>
);

const StatusDot: React.FC<{ status: ConfigStatus }> = ({ status }) => (
  <i
    className={`srv6-topo-status-dot is-${status}`}
    style={{ background: STATUS_COLOR[status] }}
    title={STATUS_LABEL[status]}
  />
);

const RuntimeBadge: React.FC<{ runtime: RuntimeStatus }> = ({ runtime }) => {
  if (!isStopped(runtime) && runtime !== 'warning') return null;
  return (
    <span className={`srv6-topo-runtime-badge is-${runtime}`} title={RUNTIME_LABEL[runtime]}>
      {RUNTIME_LABEL[runtime]}
    </span>
  );
};

const LiveBadges: React.FC<{ vbras?: Srv6VbrasState; vrrpRole?: Srv6VrrpRole }> = ({ vbras, vrrpRole }) => {
  const vb = vbrasText(vbras);
  const vr = vrrpText(vrrpRole);
  if (!vb && !vr) return null;
  return (
    <>
      {vb ? (
        <span className={`srv6-topo-live-badge is-vbras-${vbras || 'unknown'}`} title={vb}>
          {vb}
        </span>
      ) : null}
      {vr ? (
        <span className={`srv6-topo-live-badge is-vrrp-${vrrpRole || ''}`} title={`VRRP ${vr}`}>
          VRRP {vr}
        </span>
      ) : null}
    </>
  );
};

const ROLE_LABEL: Record<TopoNode['role'], string> = {
  hub: 'Hub PE',
  spoke: 'Spoke PE',
  pe: 'PE',
  ce: 'CE',
};

export const PeTopoNode = memo(({ data, selected }: NodeProps<PeNodeData>) => {
  const wanChips = (data.wanPorts || []).map((p) => (
    <span
      key={`wan:${p.ifName}`}
      className={`srv6-topo-port srv6-topo-port--wan${p.focus ? ' is-focus' : ''}`}
      title={`公网口 ${p.fullName}${data.role === 'hub' && p.count ? ` · ${p.count} 条隧道` : ''}`}
    >
      <span className="srv6-topo-port-tag">WAN</span>
      {p.ifName}
      {data.role === 'hub' && p.count && p.count > 1 ? <b>×{p.count}</b> : null}
    </span>
  ));
  const lanChips = (data.lanPorts || []).map((p) => (
    <span
      key={`lan:${p.ifName}`}
      className={`srv6-topo-port srv6-topo-port--lan${p.focus ? ' is-focus' : ''}`}
      title={`内网口 ${p.fullName}`}
    >
      <span className="srv6-topo-port-tag">LAN</span>
      {p.ifName}
    </span>
  ));

  const portLayout = data.portLayout || 'bottom';
  const topChips =
    portLayout === 'vertical-lan-top'
      ? lanChips
      : portLayout === 'vertical-wan-top'
        ? wanChips
        : [];
  const bottomChips =
    portLayout === 'vertical-lan-top'
      ? wanChips
      : portLayout === 'vertical-wan-top'
        ? lanChips
        : data.lanFirst
          ? [...lanChips, ...wanChips]
          : [...wanChips, ...lanChips];

  return (
    <div
      className={`srv6-arch-node srv6-arch-node--${data.role === 'hub' ? 'hub' : 'spoke'}${
        data.focus ? ' is-focus' : ''
      }${data.dim ? ' is-dim' : ''}${selected ? ' is-selected' : ''}${
        data.status === 'issue' ? ' is-issue' : ''
      }${isStopped(data.runtime) ? ' is-stopped' : ''}${data.runtime === 'warning' ? ' is-runtime-warn' : ''}`}
    >
      <NodeAnchors />
      {topChips.length ? <div className="srv6-topo-ports srv6-topo-ports--top">{topChips}</div> : null}
      <div className="srv6-arch-node-role">
        {ROLE_LABEL[data.role]}
        {data.focus && data.role !== 'hub' ? <span className="srv6-arch-node-badge">当前</span> : null}
        <LiveBadges vbras={data.vbras} vrrpRole={data.vrrpRole} />
        <RuntimeBadge runtime={data.runtime} />
        <StatusDot status={data.status} />
      </div>
      <div className="srv6-arch-node-name" title={data.uuid}>
        {data.name}
      </div>
      <div className="srv6-arch-node-meta">
        {data.tunnelCount} 条隧道
        {data.hubInbound ? ` · 入向合计 ${directionText(data.hubInbound)}` : ''}
      </div>
      {bottomChips.length ? <div className="srv6-topo-ports">{bottomChips}</div> : null}
    </div>
  );
});
PeTopoNode.displayName = 'PeTopoNode';

export const CeTopoNode = memo(({ data, selected }: NodeProps<CeNodeData>) => {
  const portPosition = data.portPosition || 'bottom';
  const portChips =
    data.wanPorts && data.wanPorts.length
      ? data.wanPorts.map((p) => (
          <span
            key={`cewan:${p.ifName}`}
            className={`srv6-topo-port srv6-topo-port--wan${p.focus ? ' is-focus' : ''}`}
            title={`互联口 ${p.fullName}`}
          >
            <span className="srv6-topo-port-tag">WAN</span>
            {p.ifName}
          </span>
        ))
      : null;

  return (
    <div
      className={`srv6-topo-ce${data.focus ? ' is-focus' : ''}${data.dim ? ' is-dim' : ''}${
        selected ? ' is-selected' : ''
      }${data.status === 'issue' ? ' is-issue' : ''}${isStopped(data.runtime) ? ' is-stopped' : ''}${
        data.runtime === 'warning' ? ' is-runtime-warn' : ''
      }${data.vbras || data.vrrpRole ? ' has-live' : ''}`}
      title={data.uuid}
    >
      <NodeAnchors />
      {portPosition === 'top' && portChips ? (
        <div className="srv6-topo-ports srv6-topo-ports--top">{portChips}</div>
      ) : null}
      <div className="srv6-topo-ce-main">
        <span className="srv6-topo-ce-role">CE</span>
        <span className="srv6-topo-ce-name">{data.name}</span>
        {data.shared > 1 ? <span className="srv6-topo-ce-shared">×{data.shared}</span> : null}
        <RuntimeBadge runtime={data.runtime} />
        <StatusDot status={data.status} />
      </div>
      <div className="srv6-topo-ce-live">
        <LiveBadges vbras={data.vbras} vrrpRole={data.vrrpRole} />
      </div>
      {portPosition !== 'top' && portChips ? <div className="srv6-topo-ports">{portChips}</div> : null}
    </div>
  );
});
CeTopoNode.displayName = 'CeTopoNode';

export const TOPO_NODE_TYPES = { pe: PeTopoNode, ce: CeTopoNode };
export const TOPO_EDGE_TYPES = { tunnel: TunnelEdge };

export type FlowOptions = {
  layout?: LayoutKind;
  statusMap?: Record<string, VrStatus>;
  runtimeMap?: Record<string, RuntimeStatus>;
  /** 选中后的关联集合；null 表示无选中 */
  related?: Set<string> | null;
  hoverTunnelId?: string | null;
  /** R3：隧道运行态（流量 / 公网 BGP），key = tunnelId */
  trafficMap?: Record<string, TunnelRuntime>;
  nodeLive?: Record<string, NodeRuntime>;
  attachLive?: Record<string, AttachRuntime>;
  hubAggregates?: Record<string, Srv6DirectionTraffic>;
};

export function toFlowElements(
  topo: Srv6Topology,
  nameOf: (uuid: string) => string,
  opts: FlowOptions = {},
): { nodes: Node[]; edges: Edge<TunnelEdgeData>[] } {
  const layoutKind = opts.layout || pickLayout(topo);
  const pos = layoutTopology(topo, layoutKind);
  const isVerticalHub = isVerticalHubLayout(layoutKind);
  const useHorizontalHandles = layoutKind === 'p2p';
  const statusMap = opts.statusMap || {};
  const runtimeMap = opts.runtimeMap || {};
  const related = opts.related || null;
  const dim = (id: string) => (related ? !related.has(id) : false);
  const st = (uuid: string): ConfigStatus => statusMap[uuid]?.status || 'unknown';
  const rt = (uuid: string): RuntimeStatus => runtimeOf(runtimeMap, uuid);

  const wanByPe = new Map<string, Map<string, { fullName: string; count?: number; focus: boolean }>>();
  const addPeWan = (nodeId: string, full: string | undefined, focus: boolean, countTunnel: boolean) => {
    const abbr = abbrIfName(full);
    if (!nodeId || !abbr) return;
    const m = wanByPe.get(nodeId) || new Map();
    const cur = m.get(abbr) || { fullName: String(full || '').trim() || abbr, count: countTunnel ? 0 : undefined, focus: false };
    m.set(abbr, {
      fullName: cur.fullName,
      count: countTunnel ? (cur.count ?? 0) + 1 : cur.count,
      focus: cur.focus || focus,
    });
    wanByPe.set(nodeId, m);
  };
  topo.tunnels.forEach((t) => {
    addPeWan(t.source, t.sourceWanIf || t.hubWanIf, t.focus, Boolean(t.hubWanIf));
    addPeWan(t.target, t.targetWanIf, t.focus, false);
  });

  const lanByPe = new Map<string, Map<string, { fullName: string; focus: boolean }>>();
  const wanByCe = new Map<string, Map<string, { fullName: string; focus: boolean }>>();
  topo.attaches.forEach((a) => {
    const peAbbr = abbrIfName(a.innerIf);
    if (peAbbr) {
      const m = lanByPe.get(a.peNodeId) || new Map();
      const cur = m.get(peAbbr) || { fullName: String(a.innerIf || '').trim() || peAbbr, focus: false };
      m.set(peAbbr, { fullName: cur.fullName, focus: cur.focus || a.focus });
      lanByPe.set(a.peNodeId, m);
    }
    const ceAbbr = abbrIfName(a.ceWanIf);
    if (ceAbbr) {
      const m = wanByCe.get(a.ceNodeId) || new Map();
      const cur = m.get(ceAbbr) || { fullName: String(a.ceWanIf || '').trim() || ceAbbr, focus: false };
      m.set(ceAbbr, { fullName: cur.fullName, focus: cur.focus || a.focus });
      wanByCe.set(a.ceNodeId, m);
    }
  });

  const nodes: Node[] = topo.nodes.map((n) => {
    const base = { id: n.id, position: pos[n.id] || { x: 0, y: 0 } };
    if (n.role === 'ce') {
      const ceWans = wanByCe.get(n.id);
      return {
        ...base,
        type: 'ce',
        data: {
          name: nameOf(n.uuid),
          uuid: n.uuid,
          focus: n.focus,
          shared: n.tunnelIds.length,
          status: st(n.uuid),
          runtime: rt(n.uuid),
          dim: dim(n.id),
          wanPorts: ceWans ? Array.from(ceWans.entries()).map(([ifName, v]) => ({ ifName, ...v })) : undefined,
          portPosition: isVerticalHub && n.side === 'spoke' ? 'top' : 'bottom',
          vbras: opts.nodeLive?.[n.uuid]?.vbras,
          vrrpRole: opts.nodeLive?.[n.uuid]?.vrrpRole,
        } as CeNodeData,
      };
    }
    const wans = wanByPe.get(n.id);
    const lans = lanByPe.get(n.id);
    return {
      ...base,
      type: 'pe',
      data: {
        role: n.role,
        name: nameOf(n.uuid),
        uuid: n.uuid,
        tunnelCount: n.tunnelIds.length,
        focus: n.focus,
        status: st(n.uuid),
        runtime: rt(n.uuid),
        dim: dim(n.id),
        wanPorts: wans ? Array.from(wans.entries()).map(([ifName, v]) => ({ ifName, ...v })) : undefined,
        lanPorts: lans ? Array.from(lans.entries()).map(([ifName, v]) => ({ ifName, ...v })) : undefined,
        lanFirst: topo.mode === 'p2p' && n.side === 'a',
        portLayout: isVerticalHub
          ? n.role === 'hub'
            ? 'vertical-lan-top'
            : 'vertical-wan-top'
          : 'bottom',
        vbras: opts.nodeLive?.[n.uuid]?.vbras,
        vrrpRole: opts.nodeLive?.[n.uuid]?.vrrpRole,
        hubInbound: n.role === 'hub' ? opts.hubAggregates?.[n.uuid] : undefined,
      } as PeNodeData,
    };
  });

  const nodeById = new Map(topo.nodes.map((n) => [n.id, n]));
  const uuidOf = new Map(topo.nodes.map((n) => [n.id, n.uuid]));
  const hasStatus = Object.keys(statusMap).length > 0;

  // Hub/同一端点扇出的多条隧道：沿曲线错开标签锚点，避免名称+流量框叠在一起
  const fanByEndpoint = new Map<string, string[]>();
  topo.tunnels.forEach((t) => {
    const key = t.source;
    const arr = fanByEndpoint.get(key) || [];
    arr.push(t.id);
    fanByEndpoint.set(key, arr);
  });
  const labelTForTunnel = (t: { id: string; source: string; groupSize: number }): number => {
    if (t.groupSize > 1) return 0.5; // 平行边已有垂直偏移
    const fan = fanByEndpoint.get(t.source) || [t.id];
    if (fan.length <= 1) return 0.5;
    const i = Math.max(0, fan.indexOf(t.id));
    // 在 0.34~0.66 间均匀错开
    return 0.34 + (i / Math.max(1, fan.length - 1)) * 0.32;
  };

  const edges: Edge<TunnelEdgeData>[] = [
    ...topo.attaches.map((a) => {
      const peUuid = uuidOf.get(a.peNodeId) || '';
      const ceUuid = uuidOf.get(a.ceNodeId) || '';
      const peNode = nodeById.get(a.peNodeId);
      const offline = attachOffline(peUuid, ceUuid, runtimeMap);
      const cfgIssue =
        hasStatus && (st(ceUuid) === 'issue' || st(peUuid) === 'issue') ? 'issue' : null;
      const att = opts.attachLive?.[attachKey(peUuid, ceUuid)];
      // 方案 B：接口收进节点端口栏，连线仅居中展示简洁状态，悬浮与抽屉保留双方接口详情
      const edgeSub = offline ? undefined : attachEdgeSubLabel(att);
      const ifParts = [
        a.innerIf ? `PE ${abbrIfName(a.innerIf)}` : '',
        a.ceWanIf ? `CE ${abbrIfName(a.ceWanIf)}` : '',
      ]
        .filter(Boolean)
        .join(' ↔ ');
      const tip = [ifParts, edgeSub].filter(Boolean).join(' · ') || undefined;
      const sourceHandle = useHorizontalHandles
        ? peNode?.side === 'a'
          ? 'l'
          : 'r'
        : isVerticalHub
          ? peNode?.role === 'hub'
            ? 't'
            : 'b'
          : 'c';
      const targetHandle = useHorizontalHandles
        ? peNode?.side === 'a'
          ? 'r'
          : 'l'
        : isVerticalHub
          ? peNode?.role === 'hub'
            ? 'b'
            : 't'
          : 'c';
      return {
        id: a.id,
        source: a.peNodeId,
        target: a.ceNodeId,
        sourceHandle,
        targetHandle,
        type: 'tunnel',
        className: dim(a.id) ? 'is-dim' : undefined,
        data: {
          kind: 'attach' as const,
          label: offline ? '端点离线' : edgeSub || undefined,
          subLabel: undefined,
          tip,
          focus: a.focus,
          stroke: offline ? OFFLINE_STROKE : attachStroke(att) || (cfgIssue ? STATUS_COLOR.issue : undefined),
          dashed: offline,
          labelT: 0.5,
        },
      };
    }),
    ...topo.tunnels.map((t) => {
      const offline = tunnelPeOffline(topo, t.id, runtimeMap);
      const ts = hasStatus ? tunnelStatus(topo, t.id, statusMap) : null;
      const hover = opts.hoverTunnelId === t.id;
      const trt = opts.trafficMap?.[t.id];
      let stroke: string | undefined;
      if (offline) stroke = OFFLINE_STROKE;
      else if (runtimeStroke(trt)) stroke = runtimeStroke(trt);
      else if (ts && !(t.focus && ts === 'ok')) stroke = ts === 'ok' ? '#7bc96f' : STATUS_COLOR[ts];
      const names = { toTarget: nameOf(t.targetUuid), toSource: nameOf(t.sourceUuid) };
      const wanSub = topo.mode === 'hub' && t.hubWanIf ? `WAN ${abbrIfName(t.hubWanIf)}` : undefined;
      const trafficSub = offline ? undefined : trafficSubLabel(trt, names);
      return {
        id: `t:${t.id}`,
        source: t.source,
        target: t.target,
        sourceHandle: useHorizontalHandles ? 'r' : isVerticalHub ? 'b' : 'c',
        targetHandle: useHorizontalHandles ? 'l' : isVerticalHub ? 't' : 'c',
        type: 'tunnel',
        zIndex: t.focus || hover || offline ? 2 : 1,
        className: `${dim(`t:${t.id}`) ? 'is-dim' : ''}${hover ? ' is-hover' : ''}${
          offline ? ' is-offline' : ''
        }`.trim() || undefined,
        data: {
          kind: 'tunnel' as const,
          label: offline ? '端点离线' : t.name,
          subLabel: offline
            ? t.name + (wanSub ? ` · ${wanSub}` : '')
            : trafficSub || wanSub,
          focus: t.focus || hover,
          groupIndex: t.groupIndex,
          groupSize: t.groupSize,
          stroke,
          dashed: offline,
          // 流量口径改由图例「流量说明」承载，隧道线不再弹 title
          subWarn: hasBadTraffic(trt),
          labelT: labelTForTunnel(t),
        },
      };
    }),
  ];
  return { nodes, edges };
}
