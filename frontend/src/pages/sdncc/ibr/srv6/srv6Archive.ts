/**
 * SRv6 隧道「关系档案」：与后端 srv6Tunnel.types / POST|PUT 载荷对齐。
 */
import { decideSid64Route, buildSrv6PeerRouteDestination, resolveSid64NextHop } from './srv6Ipv6';
import type { Srv6CeHaBinding } from './srv6CeHaGroupLib';
import {
  buildRrNeighborTargetsFromDomain,
  type RrNeighborTarget,
} from './srv6RrNeighbor';
import type { RrDomain } from '../../../../services/rrDomainApi';

export type Srv6PeNeighborMode = 'static' | 'rr_domain';

export type Srv6RdRtMeta = {
  rtCommon: string;
  rdMap: Record<string, string>;
};

export type Srv6BgpNeighborDelta = {
  bgpIndex: number;
  remote_ip: string;
  remote_as?: number;
  /** PE–PE / RR 公网多跳 eBGP；设备 CLI：neighbor <ip> ebgp-multihop <ttl> */
  ebgp_multihop?: number;
};

/** 公网 PE–PE / RR 邻居默认 TTL（与现网一致） */
export const SRV6_PUBLIC_EBGP_MULTIHOP = 255;

export type Srv6Ipv6RouteDelta = {
  destination: string;
  via: string;
  vrf?: string | number | null;
};

export type Srv6RdRtDelta = {
  bgpIndex: number;
  route_distinguisher: string;
  route_target: string;
};

export type Srv6ActivateAfDelta = { bgpIndex: number; peerIp: string };
export type Srv6NdcDelta = { bgpIndex: number; remote_ip: string };

export type Srv6EndpointInjectedDelta = {
  neighbors?: Srv6BgpNeighborDelta[];
  ipv6Routes?: Srv6Ipv6RouteDelta[];
  rdRt?: Srv6RdRtDelta[];
  activateAddressFamily?: Srv6ActivateAfDelta[];
  neighborDisableConnectedCheck?: Srv6NdcDelta[];
};

export type Srv6InjectedDelta = {
  peA?: Srv6EndpointInjectedDelta;
  peB?: Srv6EndpointInjectedDelta;
  ceA?: Srv6EndpointInjectedDelta;
  ceB?: Srv6EndpointInjectedDelta;
};

export type Srv6PeFingerprint = {
  publicIpv6?: string;
  publicBgpAsn?: number;
  sidPrefix?: string;
  innerIf?: string;
  innerIp?: string;
  innerVrf?: string | number;
  innerBgpAsn?: number;
  wanIf?: string;
  peerPublicNeighbor?: string;
};

export type Srv6TunnelTopology = 'S' | 'H';
export type Srv6HubVrfMode = 'REUSE_VRF' | 'DEDICATED_VRF';

export type Srv6HubSlotBinding = {
  hubPeUuid: string;
  spokePeUuid: string;
  hubPeSlot: 'peA' | 'peB';
  wanIf: string;
  lanIf?: string;
  peerPublicNeighbor: string;
  wanInventoryId?: string;
  lanInventoryId?: string;
};

export type Srv6CeFingerprint = {
  publicIpv4?: string;
  /** CE LAN 侧 IPv4（健康巡检 CE↔CE Ping 目标） */
  lanIpv4?: string;
  lanIf?: string;
  publicBgpAsn?: number;
  innerBgpAsn?: number;
  /** CE 所属 HA 组标注（端点仍是隧道 ce uuid） */
  haGroupId?: string;
  haGroupName?: string;
  /** 同组另一台成员 */
  backupVrUuid?: string;
};

export type Srv6EndpointFingerprint = {
  peA?: Srv6PeFingerprint;
  peB?: Srv6PeFingerprint;
  ceA?: Srv6CeFingerprint;
  ceB?: Srv6CeFingerprint;
};

export type Srv6TunnelArchivePayload = {
  peAInnerIf?: string;
  peBInnerIf?: string;
  rdRtMeta?: Srv6RdRtMeta | null;
  injectedDelta?: Srv6InjectedDelta;
  endpointFingerprint?: Srv6EndpointFingerprint;
  tunnelTopology?: Srv6TunnelTopology;
  hubPeSlot?: 'peA' | 'peB';
  hubBindings?: Srv6HubSlotBinding;
  hubVrfMode?: Srv6HubVrfMode;
  peANeighborMode?: Srv6PeNeighborMode;
  peBNeighborMode?: Srv6PeNeighborMode;
  peARrDomainId?: string;
  peBRrDomainId?: string;
};

/** 向导第 1 步「隧道类型」：两端 PE 角色配对意图 */
export type Srv6TunnelLinkType = 'spoke_spoke' | 'spoke_hub' | 'hub_hub';

export const tunnelLinkTypeLabel = (t?: Srv6TunnelLinkType | null): string => {
  if (t === 'spoke_hub') return 'Spoke – Hub';
  if (t === 'hub_hub') return 'Hub – Hub';
  return 'Spoke – Spoke';
};

/** 隧道类型 → 平台档案拓扑：Spoke–Hub 为 H，其余为点对点 S */
export const tunnelLinkTypeToTopology = (t?: Srv6TunnelLinkType | null): Srv6TunnelTopology =>
  t === 'spoke_hub' ? 'H' : 'S';

export const inferTunnelLinkTypeFromRoles = (
  peARole?: string,
  peBRole?: string,
): Srv6TunnelLinkType | null => {
  const a = String(peARole || '').toUpperCase();
  const b = String(peBRole || '').toUpperCase();
  if (a === 'SPOKE_PE' && b === 'SPOKE_PE') return 'spoke_spoke';
  if (a === 'HUB_PE' && b === 'HUB_PE') return 'hub_hub';
  if ((a === 'HUB_PE' && b === 'SPOKE_PE') || (b === 'HUB_PE' && a === 'SPOKE_PE')) return 'spoke_hub';
  return null;
};

/** 由两端 PE 角色推断拓扑（与后端 validateSrv6TunnelTopology 一致） */
export const inferTunnelTopologyFromRoles = (
  peARole?: string,
  peBRole?: string,
): Srv6TunnelTopology | null => {
  const link = inferTunnelLinkTypeFromRoles(peARole, peBRole);
  if (!link) return null;
  return tunnelLinkTypeToTopology(link);
};

export const resolveHubPeSlotFromRoles = (
  peARole?: string,
  peBRole?: string,
): 'peA' | 'peB' | null => {
  const a = String(peARole || '').toUpperCase();
  const b = String(peBRole || '').toUpperCase();
  if (a === 'HUB_PE' && b === 'SPOKE_PE') return 'peA';
  if (b === 'HUB_PE' && a === 'SPOKE_PE') return 'peB';
  return null;
};

/**
 * Spoke–Hub 创建向导：允许先选任意一端 Hub，即可展开 Hub 互联配置。
 * - 两端已齐 H+S → 与 resolveHubPeSlotFromRoles 一致
 * - 仅一端为 HUB_PE（对端未选或非 Hub）→ 该端为 Hub 槽位
 * - 非 spoke_hub 链路类型 → null
 */
export const resolveHubPeSlotForWizard = (
  peARole?: string,
  peBRole?: string,
  linkType?: Srv6TunnelLinkType | null,
): 'peA' | 'peB' | null => {
  if (linkType !== 'spoke_hub') return resolveHubPeSlotFromRoles(peARole, peBRole);
  const full = resolveHubPeSlotFromRoles(peARole, peBRole);
  if (full) return full;
  const a = String(peARole || '').toUpperCase();
  const b = String(peBRole || '').toUpperCase();
  if (a === 'HUB_PE' && b !== 'HUB_PE') return 'peA';
  if (b === 'HUB_PE' && a !== 'HUB_PE') return 'peB';
  return null;
};

const trimPrefix = (v?: string): string | undefined => {
  if (!v) return undefined;
  const s = String(v);
  return s.includes('/') ? s.split('/')[0] : s;
};

const ipv6HostFromRaw = (raw?: string): string | undefined => {
  const s = String(raw || '').trim();
  if (!s) return undefined;
  const host = s.split('/')[0]?.trim();
  if (!host || host.startsWith('fe80:')) return undefined;
  return host;
};

const extractPortIpv6 = (cfg: any, portIndex: number): string | undefined => {
  if (!cfg || typeof cfg !== 'object') return undefined;
  const keys = Object.keys(cfg);
  for (const k of keys) {
    if (k.startsWith('interfaces_') || k.startsWith('subinterfaces_')) {
      const arr = cfg[k];
      if (Array.isArray(arr) && arr[portIndex]) {
        const ip = ipv6HostFromRaw(arr[portIndex]?.ipv6_static || arr[portIndex]?.ipv6);
        if (ip) return ip;
      }
    }
  }
  return undefined;
};

const rowHostIpPreferV4 = (it: any): string | undefined => {
  const v4 = trimPrefix(it?.ipv4_static || it?.ipv4);
  if (v4) return v4;
  return ipv6HostFromRaw(it?.ipv6_static || it?.ipv6);
};

const extractPortIp = (cfg: any, portIndex: number): string | undefined => {
  if (!cfg || typeof cfg !== 'object') return undefined;
  const keys = Object.keys(cfg);
  for (const k of keys) {
    if (k.startsWith('interfaces_') || k.startsWith('subinterfaces_')) {
      const arr = cfg[k];
      if (Array.isArray(arr) && arr[portIndex]) {
        const ip = rowHostIpPreferV4(arr[portIndex]);
        if (ip) return ip;
      }
    }
  }
  if (portIndex === 0) {
    return trimPrefix(cfg.ipv4_static || cfg.ipv4) || ipv6HostFromRaw(cfg.ipv6_static || cfg.ipv6);
  }
  return undefined;
};

const extractInterfaceIp = (cfg: any, ifName?: string): string | undefined => {
  if (!cfg || !ifName) return undefined;
  for (const k of Object.keys(cfg)) {
    if (!k.startsWith('interfaces_') && !k.startsWith('subinterfaces_')) continue;
    const arr = cfg[k];
    if (!Array.isArray(arr)) continue;
    for (const it of arr) {
      if (String(it?.name || '') === ifName) return rowHostIpPreferV4(it);
    }
  }
  return undefined;
};

const extractInterfaceIpv6 = (cfg: any, ifName?: string): string | undefined => {
  if (!cfg || !ifName) return undefined;
  for (const k of Object.keys(cfg)) {
    if (!k.startsWith('interfaces_') && !k.startsWith('subinterfaces_')) continue;
    const arr = cfg[k];
    if (!Array.isArray(arr)) continue;
    for (const it of arr) {
      if (String(it?.name || '') === ifName) {
        return ipv6HostFromRaw(it?.ipv6_static || it?.ipv6);
      }
    }
  }
  return undefined;
};

const extractInterfaceVrf = (cfg: any, ifName?: string): string | number | undefined => {
  if (!cfg || !ifName) return undefined;
  for (const k of Object.keys(cfg)) {
    if (!k.startsWith('interfaces_') && !k.startsWith('subinterfaces_')) continue;
    const arr = cfg[k];
    if (!Array.isArray(arr)) continue;
    for (const it of arr) {
      if (String(it?.name || '') === ifName) {
        const vrf = it?.vrf;
        if (vrf !== undefined && vrf !== null && String(vrf) !== '') return vrf;
      }
    }
  }
  return undefined;
};

const pickBgpAsnAt = (cfg: any, idx: number): number | undefined => {
  const arr = Array.isArray(cfg?.bgp) ? cfg.bgp : [];
  const asn = arr[idx]?.asn;
  if (typeof asn === 'number' && Number.isFinite(asn)) return asn;
  if (asn !== undefined && asn !== null && String(asn).trim() !== '') {
    const n = Number(asn);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
};

/** 提取 BGP ASN：优先第 idx 个结构体，其次第 0 个（公网兜底） */
const extractBgpAsnAt = (cfg: any, idx: number): number | undefined => {
  const at = pickBgpAsnAt(cfg, idx);
  if (at !== undefined) return at;
  return pickBgpAsnAt(cfg, 0);
};

const asnFromUnknown = (raw: unknown): number | undefined => {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
};

const lanIfNameOf = (row: any): string => String(row?.ifName || row?.lanName || '').trim();

const asnFromLanMetaRow = (row: any): number | undefined => {
  if (!row || typeof row !== 'object') return undefined;
  return asnFromUnknown(row.lanBgp?.asn ?? row.privateAsn ?? row.asn);
};

export type InnerBgpAsnInventory = {
  lan?: Array<{ ifName?: string; privateAsn?: number }>;
};

/**
 * PE 内网（所选 LAN / VRF）BGP ASN。
 * 不得固定取 bgp[1]：公网段可能在 [0] 或 [1]，Hub 多 LAN 时目标 VRF 可能在 [2+]。
 * Hub inventory.privateAsn 优先于设备已有 VRF BGP：materialize 会把段 ASN 改成 inventory，
 * CE remote-as / 指纹须与即将下发的 PE 本端 ASN 一致，避免「PE 已改、CE 仍旧」。
 */
export const extractInnerBgpAsn = (
  cfg: any,
  innerIf?: string,
  opts?: { hubInventory?: InnerBgpAsnInventory },
): number | undefined => {
  const ifName = String(innerIf || '').trim();
  if (ifName) {
    const optLan = opts?.hubInventory?.lan;
    const towerLan = cfg?._towerHubInventory?.lan;
    const inventoryLan = [
      ...(Array.isArray(optLan) ? optLan : []),
      ...(Array.isArray(towerLan) ? towerLan : []),
    ];
    const invHit = inventoryLan.find((l) => String(l?.ifName || '').trim() === ifName);
    const invAsn = asnFromUnknown(invHit?.privateAsn);
    if (invAsn !== undefined) return invAsn;
  }
  const vrf = ifName ? extractInterfaceVrf(cfg, ifName) : undefined;
  if (vrf !== undefined) {
    const idx = findBgpIndexByVrf(cfg, vrf);
    if (idx !== undefined) {
      const asn = pickBgpAsnAt(cfg, idx);
      if (asn !== undefined) return asn;
    }
  }
  if (ifName) {
    const pe = cfg?.pe && typeof cfg.pe === 'object' ? cfg.pe : undefined;
    const lanList = [
      ...(Array.isArray(pe?.lanConfig) ? pe.lanConfig : []),
      ...(Array.isArray(pe?.lanConfigs) ? pe.lanConfigs : []),
    ];
    const metaHit = lanList.find((r: any) => lanIfNameOf(r) === ifName);
    const metaAsn = asnFromLanMetaRow(metaHit);
    if (metaAsn !== undefined) return metaAsn;
  }
  return extractBgpAsnAt(cfg, 1);
};

const extractSrv6Prefix = (cfg: any): string | undefined => {
  const top = cfg?.segment_routing_srv6?.prefix;
  if (typeof top === 'string' && top.trim()) return top.trim();
  const legacy =
    cfg?.pe?.publicConfig?.sidPrefix ?? cfg?.pe?.sidPrefix ?? cfg?.sidPrefix;
  return typeof legacy === 'string' && legacy.trim() ? legacy.trim() : undefined;
};

const isPublicBgpBlock = (b: any) =>
  b && typeof b === 'object' && (!b.vrf || b.vrf === 0 || b.vrf === '0');

/** 与 Create.buildPeConfigForPlatformStorage / computePublicBgpIndex 一致：以 bgp[] 实际公网段为准 */
const computePublicBgpIndex = (cfg: any): number => {
  const bgpArr = Array.isArray(cfg?.bgp) ? cfg.bgp : [];
  const idx = bgpArr.findIndex(isPublicBgpBlock);
  return idx >= 0 ? idx : 0;
};

const findBgpIndexByVrf = (cfg: any, targetVrf: any): number | undefined => {
  if (targetVrf === undefined || targetVrf === null || String(targetVrf) === '') return undefined;
  const bgpArr = Array.isArray(cfg?.bgp) ? cfg.bgp : [];
  const idx = bgpArr.findIndex((b: any) => String(b?.vrf) === String(targetVrf));
  return idx >= 0 ? idx : undefined;
};

const extractCeWanIpv4 = (cfg: any): string | undefined => {
  const wanName =
    cfg?.ce?.publicConfig?.wanName ||
    cfg?.ce?.publicConfig?.wanDev ||
    cfg?.ce?.wanDev;
  if (wanName) {
    for (const k of Object.keys(cfg || {})) {
      if (!k.startsWith('interfaces_') && !k.startsWith('subinterfaces_')) continue;
      const arr = cfg[k];
      if (!Array.isArray(arr)) continue;
      for (const it of arr) {
        if (String(it?.name || '') === String(wanName)) {
          return trimPrefix(it?.ipv4_static || it?.ipv4);
        }
      }
    }
  }
  if (!cfg || typeof cfg !== 'object') return undefined;
  for (const k of Object.keys(cfg)) {
    if (!k.startsWith('interfaces_') && !k.startsWith('subinterfaces_')) continue;
    const arr = cfg[k];
    if (Array.isArray(arr) && arr[0]) {
      const ip = trimPrefix(arr[0]?.ipv4_static || arr[0]?.ipv4);
      if (ip) return ip;
    }
  }
  return trimPrefix(cfg?.ipv4_static || cfg?.ipv4);
};

const extractCeLanIpv4 = (cfg: any): string | undefined => {
  const ce = cfg?.ce;
  if (ce && typeof ce === 'object') {
    const lanConfig = Array.isArray(ce.lanConfig) ? ce.lanConfig : [];
    for (const row of lanConfig) {
      const direct = trimPrefix(row?.lanIpv4 ?? row?.ifIpv4);
      if (direct) return direct;
      const lanName = String(row?.lanName || row?.ifName || '').trim();
      if (lanName) {
        const byName = extractInterfaceIp(cfg, lanName);
        if (byName) return byName;
      }
    }
    const topDirect = trimPrefix(ce.lanIpv4 ?? ce.ifIpv4);
    if (topDirect) return topDirect;
    const topLan = String(ce.lanName || ce.ifName || '').trim();
    if (topLan) {
      const byName = extractInterfaceIp(cfg, topLan);
      if (byName) return byName;
    }
  }
  return extractPortIp(cfg, 1);
};

const extractCeLanIf = (cfg: any): string | undefined => {
  const ce = cfg?.ce;
  if (!ce || typeof ce !== 'object') return undefined;
  const lanConfig = Array.isArray(ce.lanConfig) ? ce.lanConfig : [];
  for (const row of lanConfig) {
    const name = String(row?.lanName || row?.ifName || '').trim();
    if (name) return name;
  }
  const top = String(ce.lanName || ce.ifName || '').trim();
  return top || undefined;
};

const buildPeFingerprint = (
  cfg: any,
  innerIf?: string,
  hubMeta?: {
    wanIf?: string;
    peerPublicNeighbor?: string;
    hubInventory?: InnerBgpAsnInventory;
  },
): Srv6PeFingerprint => ({
  publicIpv6: hubMeta?.wanIf
    ? extractInterfaceIpv6(cfg, hubMeta.wanIf) ?? extractPortIpv6(cfg, 0)
    : extractPortIpv6(cfg, 0),
  publicBgpAsn: extractBgpAsnAt(cfg, 0),
  sidPrefix: extractSrv6Prefix(cfg),
  innerIf,
  innerIp: innerIf ? extractInterfaceIp(cfg, innerIf) : extractPortIp(cfg, 1),
  innerVrf: innerIf ? extractInterfaceVrf(cfg, innerIf) : undefined,
  innerBgpAsn: extractInnerBgpAsn(cfg, innerIf, { hubInventory: hubMeta?.hubInventory }),
  wanIf: hubMeta?.wanIf,
  peerPublicNeighbor: hubMeta?.peerPublicNeighbor,
});

type HubArchiveContext = {
  topology: Srv6TunnelTopology;
  hubPeSlot: 'peA' | 'peB';
  hubBindings?: Srv6HubSlotBinding;
  hubInventory?: HubInventoryLite;
};

export type HubInventoryLite = {
  wan: Array<{ id: string; ifName: string; ipv6: string; ipv4?: string }>;
  lan: Array<{
    id: string;
    ifName: string;
    vrf: number;
    privateAsn: number;
    routerId: string;
    ipv4?: string;
    ipv6?: string;
  }>;
};

const resolveWanFromHubInventory = (
  inventory: HubInventoryLite | undefined,
  bindings?: Srv6HubSlotBinding,
): { ifName?: string; ipv6Host?: string } => {
  if (!bindings) return {};
  const wan =
    inventory?.wan.find((w) => w.id === bindings.wanInventoryId) ??
    inventory?.wan.find((w) => w.ifName === bindings.wanIf);
  if (wan) {
    return { ifName: wan.ifName, ipv6Host: ipv6HostFromRaw(wan.ipv6) };
  }
  return bindings.wanIf ? { ifName: bindings.wanIf } : {};
};

const resolvePePePublicEndpoint = (
  selfKey: 'peA' | 'peB',
  peConfigs: { peA?: any; peB?: any },
  hubCtx?: HubArchiveContext,
): { ip?: string; asn?: number } => {
  const peerKey = selfKey === 'peA' ? 'peB' : 'peA';
  const peerCfg = peConfigs[peerKey];
  if (!peerCfg) return {};
  if (!hubCtx || hubCtx.topology === 'S') {
    return { ip: extractPortIpv6(peerCfg, 0), asn: extractBgpAsnAt(peerCfg, 0) };
  }
  if (selfKey === hubCtx.hubPeSlot) {
    const ip = hubCtx.hubBindings?.peerPublicNeighbor || extractPortIpv6(peerCfg, 0);
    return { ip, asn: extractBgpAsnAt(peerCfg, 0) };
  }
  const hubCfg = peConfigs[hubCtx.hubPeSlot];
  const invWan = resolveWanFromHubInventory(hubCtx.hubInventory, hubCtx.hubBindings);
  const wanIf = invWan.ifName ?? hubCtx.hubBindings?.wanIf;
  const ip =
    (wanIf && hubCfg ? extractInterfaceIpv6(hubCfg, wanIf) : undefined) ??
    invWan.ipv6Host ??
    extractPortIpv6(hubCfg, 0);
  return { ip, asn: extractBgpAsnAt(hubCfg, 0) };
};

const buildCeFingerprint = (cfg: any): Srv6CeFingerprint => ({
  publicIpv4: extractCeWanIpv4(cfg),
  lanIpv4: extractCeLanIpv4(cfg),
  lanIf: extractCeLanIf(cfg),
  publicBgpAsn: extractBgpAsnAt(cfg, 0),
  innerBgpAsn: extractBgpAsnAt(cfg, 1),
});

type PeNeighborArchiveContext = {
  mode?: Srv6PeNeighborMode;
  rrDomain?: RrDomain | null;
};

const appendRrNeighborsToDelta = (
  delta: Srv6EndpointInjectedDelta,
  pubIdx: number,
  targets: RrNeighborTarget[],
) => {
  targets.forEach((t) => {
    delta.neighbors = [
      ...(delta.neighbors || []),
      {
        bgpIndex: pubIdx,
        remote_ip: t.neighborAddress,
        remote_as: t.remoteAs,
        ebgp_multihop: SRV6_PUBLIC_EBGP_MULTIHOP,
      },
    ];
    delta.activateAddressFamily = [
      ...(delta.activateAddressFamily || []),
      { bgpIndex: pubIdx, peerIp: t.neighborAddress },
    ];
    delta.neighborDisableConnectedCheck = [
      ...(delta.neighborDisableConnectedCheck || []),
      { bgpIndex: pubIdx, remote_ip: t.neighborAddress },
    ];
  });
};

const buildPeInjectedDelta = (
  selfKey: 'peA' | 'peB',
  peConfigs: { peA?: any; peB?: any },
  ceConfigs: { ceA?: any; ceB?: any },
  innerIf: string | undefined,
  rdRtMeta: Srv6RdRtMeta | null,
  /** 注入后写入平台库的配置：bgpIndex 须与此一致，避免删除回退时摘错段 */
  injectedSelfCfg?: any,
  hubCtx?: HubArchiveContext,
  neighborCtx?: PeNeighborArchiveContext,
): Srv6EndpointInjectedDelta | undefined => {
  const selfCfg = peConfigs[selfKey];
  if (!selfCfg) return undefined;
  const idxSource = injectedSelfCfg ?? selfCfg;
  const peerKey = selfKey === 'peA' ? 'peB' : 'peA';
  const ceKey = selfKey === 'peA' ? 'ceA' : 'ceB';
  const peerCfg = peConfigs[peerKey];
  const ceCfg = ceConfigs[ceKey];
  const rdKey = selfKey;
  const vrf = innerIf ? extractInterfaceVrf(selfCfg, innerIf) : undefined;

  const delta: Srv6EndpointInjectedDelta = {};
  const pubIdx = computePublicBgpIndex(idxSource);

  const neighborMode = neighborCtx?.mode ?? 'static';
  if (neighborMode === 'rr_domain' && neighborCtx?.rrDomain) {
    const targets = buildRrNeighborTargetsFromDomain(neighborCtx.rrDomain);
    if (targets.length > 0) {
      appendRrNeighborsToDelta(delta, pubIdx, targets);
    }
  } else if (peerCfg) {
    const { ip: peerPublicIp, asn: peerAsn } = resolvePePePublicEndpoint(selfKey, peConfigs, hubCtx);
    if (peerPublicIp) {
      delta.neighbors = [
        ...(delta.neighbors || []),
        {
          bgpIndex: pubIdx,
          remote_ip: peerPublicIp,
          remote_as: peerAsn ?? 0,
          ebgp_multihop: SRV6_PUBLIC_EBGP_MULTIHOP,
        },
      ];
      delta.activateAddressFamily = [
        ...(delta.activateAddressFamily || []),
        { bgpIndex: pubIdx, peerIp: peerPublicIp },
      ];
      delta.neighborDisableConnectedCheck = [
        ...(delta.neighborDisableConnectedCheck || []),
        { bgpIndex: pubIdx, remote_ip: peerPublicIp },
      ];
    }
  }

  if (ceCfg && vrf !== undefined) {
    const cePublicIp = extractPortIp(ceCfg, 0);
    const ceAsnInner = extractBgpAsnAt(ceCfg, 1);
    const bgpIdx = findBgpIndexByVrf(idxSource, vrf) ?? 1;
    if (cePublicIp) {
      delta.neighbors = [
        ...(delta.neighbors || []),
        { bgpIndex: bgpIdx, remote_ip: cePublicIp, remote_as: ceAsnInner ?? 0 },
      ];
    }
  }

  if (rdRtMeta?.rtCommon && rdRtMeta.rdMap?.[rdKey] && vrf !== undefined) {
    const bgpIdx = findBgpIndexByVrf(idxSource, vrf) ?? 1;
    delta.rdRt = [
      {
        bgpIndex: bgpIdx,
        route_distinguisher: rdRtMeta.rdMap[rdKey],
        route_target: rdRtMeta.rtCommon,
      },
    ];
  }

  if (peerCfg && vrf !== undefined) {
    const peerPrefix = extractSrv6Prefix(peerCfg);
    const dest = buildSrv6PeerRouteDestination(peerPrefix);
    // §14.14.1：SID/64 的 via 优先取本端所选 Hub WAN 公网 IPv6 网关（resolveSid64Via + wanIf）。
    const sid64WanIf =
      hubCtx?.topology === 'H' && selfKey === hubCtx.hubPeSlot
        ? resolveWanFromHubInventory(hubCtx.hubInventory, hubCtx.hubBindings).ifName ??
          hubCtx.hubBindings?.wanIf
        : undefined;
    const nextHop = resolveSid64NextHop(selfCfg, peerCfg, sid64WanIf);
    const via = nextHop?.via;
    const localWanIp = sid64WanIf
      ? extractInterfaceIpv6(selfCfg, sid64WanIf) ?? extractPortIpv6(selfCfg, 0)
      : extractPortIpv6(selfCfg, 0);
    if (dest && via) {
      const decided = decideSid64Route(dest, via, localWanIp);
      if (decided.decision === 'invalid') {
        throw new Error(decided.message);
      }
      const sidRows =
        decided.decision === 'inject'
          ? [{ destination: dest, via, ...(nextHop?.dev ? { dev: nextHop.dev } : {}) }]
          : [];
      delta.ipv6Routes = [
        ...(delta.ipv6Routes || []),
        ...sidRows,
        { destination: '::/0', vrf, via: 'nexthop-vrf 0' },
      ];
    }
  }

  return delta;
};

const buildCeInjectedDelta = (
  ceCfg: any,
  peCfg: any,
  peInnerIf?: string,
  hubInventory?: InnerBgpAsnInventory,
): Srv6EndpointInjectedDelta | undefined => {
  if (!ceCfg || !peCfg) return undefined;
  const peInnerIp = peInnerIf ? extractInterfaceIp(peCfg, peInnerIf) : extractPortIp(peCfg, 1);
  const peAsnInner = extractInnerBgpAsn(peCfg, peInnerIf, { hubInventory });
  if (!peInnerIp) return undefined;
  return {
    neighbors: [{ bgpIndex: 0, remote_ip: peInnerIp, remote_as: peAsnInner ?? 0 }],
  };
};

export type BuildTunnelArchiveInput = {
  peA?: string;
  peB?: string;
  peAInnerIf?: string;
  peBInnerIf?: string;
  peConfigs: { peA?: any; peB?: any };
  ceConfigs: { ceA?: any; ceB?: any };
  /** 注入后即将写入平台库的 PE 配置（用于指纹） */
  peStorageCfgs?: { peA?: any; peB?: any };
  cePreviewCfgs?: { ceA?: any; ceB?: any };
  rdRtMeta: Srv6RdRtMeta | null;
  tunnelTopology?: Srv6TunnelTopology;
  hubPeSlot?: 'peA' | 'peB';
  hubVrfMode?: Srv6HubVrfMode;
  hubWanIf?: string;
  hubLanIf?: string;
  hubWanInventoryId?: string;
  hubLanInventoryId?: string;
  hubInventory?: HubInventoryLite;
  ceAHaBinding?: Srv6CeHaBinding | null;
  ceBHaBinding?: Srv6CeHaBinding | null;
  peANeighborMode?: Srv6PeNeighborMode;
  peBNeighborMode?: Srv6PeNeighborMode;
  peARrDomain?: RrDomain | null;
  peBRrDomain?: RrDomain | null;
};

export const buildTunnelArchive = (input: BuildTunnelArchiveInput): Srv6TunnelArchivePayload => {
  const {
    peA,
    peB,
    peAInnerIf,
    peBInnerIf,
    peConfigs,
    ceConfigs,
    peStorageCfgs,
    cePreviewCfgs,
    rdRtMeta,
    tunnelTopology = 'S',
    hubPeSlot,
    hubVrfMode,
    hubWanIf,
    hubLanIf,
    hubWanInventoryId,
    hubLanInventoryId,
    hubInventory,
    ceAHaBinding,
    ceBHaBinding,
    peANeighborMode = 'static',
    peBNeighborMode = 'static',
    peARrDomain,
    peBRrDomain,
  } = input;

  let hubBindings: Srv6HubSlotBinding | undefined;
  const hubCtx: HubArchiveContext | undefined =
    tunnelTopology === 'H' && hubPeSlot
      ? { topology: 'H', hubPeSlot, hubBindings: undefined, hubInventory }
      : undefined;

  if (tunnelTopology === 'H' && hubPeSlot && hubWanIf && peA && peB) {
    const hubUuid = hubPeSlot === 'peA' ? peA : peB;
    const spokeUuid = hubPeSlot === 'peA' ? peB : peA;
    const spokeCfg = hubPeSlot === 'peA' ? peConfigs.peB : peConfigs.peA;
    const lanIf = hubLanIf || (hubPeSlot === 'peA' ? peAInnerIf : peBInnerIf);
    const peerPublicNeighbor = extractPortIpv6(spokeCfg, 0) || '';
    hubBindings = {
      hubPeUuid: hubUuid,
      spokePeUuid: spokeUuid,
      hubPeSlot,
      wanIf: hubWanIf,
      wanInventoryId: hubWanInventoryId || undefined,
      lanIf: lanIf || undefined,
      lanInventoryId: hubLanInventoryId || undefined,
      peerPublicNeighbor,
    };
    if (hubCtx) hubCtx.hubBindings = hubBindings;
  }

  const injectedDelta: Srv6InjectedDelta = {};
  const peADelta = buildPeInjectedDelta(
    'peA',
    peConfigs,
    ceConfigs,
    peAInnerIf,
    rdRtMeta,
    peStorageCfgs?.peA,
    hubCtx,
    { mode: peANeighborMode, rrDomain: peARrDomain },
  );
  const peBDelta = buildPeInjectedDelta(
    'peB',
    peConfigs,
    ceConfigs,
    peBInnerIf,
    rdRtMeta,
    peStorageCfgs?.peB,
    hubCtx,
    { mode: peBNeighborMode, rrDomain: peBRrDomain },
  );
  if (peADelta) injectedDelta.peA = peADelta;
  if (peBDelta) injectedDelta.peB = peBDelta;

  const ceADelta = buildCeInjectedDelta(
    cePreviewCfgs?.ceA ?? ceConfigs.ceA,
    peStorageCfgs?.peA ?? peConfigs.peA,
    peAInnerIf,
    hubPeSlot === 'peA' ? hubInventory : undefined,
  );
  const ceBDelta = buildCeInjectedDelta(
    cePreviewCfgs?.ceB ?? ceConfigs.ceB,
    peStorageCfgs?.peB ?? peConfigs.peB,
    peBInnerIf,
    hubPeSlot === 'peB' ? hubInventory : undefined,
  );
  if (ceADelta) injectedDelta.ceA = ceADelta;
  if (ceBDelta) injectedDelta.ceB = ceBDelta;

  const endpointFingerprint: Srv6EndpointFingerprint = {};
  const peAfp = peStorageCfgs?.peA ?? peConfigs.peA;
  const peBfp = peStorageCfgs?.peB ?? peConfigs.peB;
  const ceAfp = cePreviewCfgs?.ceA ?? ceConfigs.ceA;
  const ceBfp = cePreviewCfgs?.ceB ?? ceConfigs.ceB;
  if (peAfp) {
    endpointFingerprint.peA = buildPeFingerprint(
      peAfp,
      peAInnerIf,
      hubPeSlot === 'peA' && hubBindings
        ? {
            wanIf: hubBindings.wanIf,
            peerPublicNeighbor: hubBindings.peerPublicNeighbor,
            hubInventory,
          }
        : { hubInventory: hubPeSlot === 'peA' ? hubInventory : undefined },
    );
  }
  if (peBfp) {
    endpointFingerprint.peB = buildPeFingerprint(
      peBfp,
      peBInnerIf,
      hubPeSlot === 'peB' && hubBindings
        ? {
            wanIf: hubBindings.wanIf,
            peerPublicNeighbor: hubBindings.peerPublicNeighbor,
            hubInventory,
          }
        : { hubInventory: hubPeSlot === 'peB' ? hubInventory : undefined },
    );
  }
  const mergeCeFingerprint = (
    cfg: unknown,
    binding?: Srv6CeHaBinding | null,
  ): Srv6CeFingerprint | undefined => {
    if (!cfg && !binding) return undefined;
    return {
      ...(cfg ? buildCeFingerprint(cfg) : {}),
      ...(binding
        ? {
            haGroupId: binding.haGroupId,
            haGroupName: binding.haGroupName,
            backupVrUuid: binding.backupVrUuid,
          }
        : {}),
    };
  };
  const ceAMerged = mergeCeFingerprint(ceAfp, ceAHaBinding);
  const ceBMerged = mergeCeFingerprint(ceBfp, ceBHaBinding);
  if (ceAMerged) endpointFingerprint.ceA = ceAMerged;
  if (ceBMerged) endpointFingerprint.ceB = ceBMerged;

  return {
    peAInnerIf,
    peBInnerIf,
    rdRtMeta,
    injectedDelta,
    endpointFingerprint,
    tunnelTopology,
    hubPeSlot: tunnelTopology === 'H' ? hubPeSlot : undefined,
    hubBindings: tunnelTopology === 'H' ? hubBindings : undefined,
    hubVrfMode: tunnelTopology === 'H' ? hubVrfMode : undefined,
    peANeighborMode,
    peBNeighborMode,
    peARrDomainId: peARrDomain?.id,
    peBRrDomainId: peBRrDomain?.id,
  };
};
