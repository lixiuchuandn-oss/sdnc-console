import React from 'react';
import { Skeleton, Tag } from 'antd';
import {
  getVrHealthStatusKey,
  ibrVrRowId,
  ibrVrRowRole,
  normalizeVrRoleLabel,
} from '../lib/ibrVrCatalog';
import { pickPrimaryIpv4Cidr } from './vrIpv4Utils';
import { filterLinkLocalIpv6, pickIfaceIpv6FromDevice } from './vrIpv6Utils';

export { getVrHealthStatusKey, normalizeVrRoleLabel };

export function matchVrListRoleFilter(role: string | undefined, filter: string): boolean {
  const r = String(role || '').trim();
  if (filter === '未设置') return !r;
  if (filter === 'PE') return r === 'PE' || r === 'SPOKE_PE' || r === 'HUB_PE';
  return r === filter;
}

export function vrRoleTagColor(role: string): string | undefined {
  if (role === 'CE') return 'blue';
  if (role === '标准') return 'green';
  if (role === 'SASE') return 'purple';
  if (role === 'PE' || role === 'SPOKE_PE' || role === 'HUB_PE') return 'geekblue';
  return undefined;
}

export const VrRoleTag: React.FC<{ role?: string; loading?: boolean }> = ({ role, loading }) => {
  if (loading && !String(role || '').trim()) {
    return <Skeleton.Button active size="small" style={{ width: 52, height: 22 }} />;
  }
  const r = String(role || '').trim();
  if (!r) return <span style={{ color: 'rgba(0,0,0,0.45)' }}>未设置</span>;
  return <Tag color={vrRoleTagColor(r)}>{normalizeVrRoleLabel(r)}</Tag>;
};

function pushInterfaceArray(target: Array<Record<string, unknown>>, value: unknown): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (item && typeof item === 'object') target.push(item as Record<string, unknown>);
  }
}

/** GigabitEthernet 0/7/0 与 GigabitEthernet0/7/0 视为同一口 */
function physicalIfaceKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, '');
}

function ifaceTrafficScore(iface: Record<string, unknown>): number {
  return [
    iface.receivePacketsPerSecond,
    iface.transmitPacketsPerSecond,
    iface.receiveRateBps,
    iface.transmitRateBps,
  ].reduce<number>((score, value) => score + (Number(value) > 0 ? 1 : 0), 0);
}

const TRAFFIC_FIELDS = [
  'receivePacketsPerSecond',
  'transmitPacketsPerSecond',
  'receiveRateBps',
  'transmitRateBps',
] as const;

/**
 * 列表行会同时带上摊平后的 VR3 字段和 vr3_info 原文，同一网口会进两次。
 * 按网口名留一份。地址保留先出现的那份，实时计数只在后者更高时补上，避免合计被加两次。
 */
function dedupePhysicalInterfaces(
  ifaces: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const byName = new Map<string, Record<string, unknown>>();
  const nameless: Array<Record<string, unknown>> = [];
  for (const iface of ifaces) {
    const key = physicalIfaceKey(String(iface.name || ''));
    if (!key) {
      nameless.push(iface);
      continue;
    }
    const prev = byName.get(key);
    if (!prev) {
      byName.set(key, iface);
      continue;
    }
    if (ifaceTrafficScore(iface) <= ifaceTrafficScore(prev)) continue;
    const merged: Record<string, unknown> = { ...prev };
    for (const field of TRAFFIC_FIELDS) merged[field] = iface[field];
    byName.set(key, merged);
  }
  return [...byName.values(), ...nameless];
}

/** 聚合 VR1/VR3 缓存与 interfaces_* 分片中的物理网口 */
export function collectVrPhysicalInterfaces(row: Record<string, unknown>): Array<Record<string, unknown>> {
  const all: Array<Record<string, unknown>> = [];
  pushInterfaceArray(all, row.interfaces);
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith('interfaces_')) pushInterfaceArray(all, value);
  }
  const vr3 = row.vr3_info;
  if (vr3 && typeof vr3 === 'object' && !Array.isArray(vr3)) {
    const vr3Obj = vr3 as Record<string, unknown>;
    pushInterfaceArray(all, vr3Obj.interfaces);
    for (const [key, value] of Object.entries(vr3Obj)) {
      if (key.startsWith('interfaces_')) pushInterfaceArray(all, value);
    }
  }
  return dedupePhysicalInterfaces(all)
    .filter((iface) => {
      const name = String(iface.name || '').toLowerCase();
      return (
        name.startsWith('gigabitethernet') ||
        name.startsWith('ge') ||
        name.startsWith('ethernet') ||
        name.startsWith('ten-gigabitethernet') ||
        name.startsWith('eth')
      );
    })
    .sort((a, b) =>
      String(a.name || '').localeCompare(String(b.name || ''), undefined, {
        numeric: true,
        sensitivity: 'base',
      }),
    );
}

function cleanEndpointAddr(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s || s === '-' || s.includes('未初始化')) return '';
  return s;
}

/** PaaS 遥测把一块口上的全部 L3 拼成一个 ip 字符串。按地址族拆开，IPv4 行不带 IPv6。 */
function familiesFromTelemetry(raw: string): { ipv4: string; ipv6: string } {
  const v4: string[] = [];
  const v6: string[] = [];
  for (const token of raw.split(/[\s,;]+/)) {
    const item = token.trim();
    if (!item) continue;
    const v4hit = pickPrimaryIpv4Cidr(item);
    if (v4hit) {
      v4.push(v4hit);
      continue;
    }
    if (item.includes(':')) {
      const v6hit = filterLinkLocalIpv6(item);
      if (v6hit) v6.push(v6hit);
    }
  }
  return { ipv4: v4.join(', '), ipv6: v6.join(', ') };
}

/** 按归一化口名查找物理口（GigabitEthernet 0/a/0 === GigabitEthernet0/a/0）。 */
export function findVrPhysicalIfaceByName(
  ifaces: Array<Record<string, unknown>>,
  name: string,
): Record<string, unknown> | null {
  const target = physicalIfaceKey(name);
  if (!target) return null;
  for (const iface of ifaces) {
    if (physicalIfaceKey(String(iface?.name || '')) === target) return iface;
  }
  return null;
}

function parseRoleConfigFromRow(row: Record<string, unknown>): Record<string, unknown> | null {
  const vrctl = row.vr_tower_vrctl as Record<string, unknown> | undefined;
  const raw = vrctl?.config_json ?? vrctl?.configJson;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* ignore malformed config_json */
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  const vr2 = row.vr2_info;
  if (vr2 && typeof vr2 === 'object' && !Array.isArray(vr2)) {
    return vr2 as Record<string, unknown>;
  }
  return null;
}

function extractRoleWanIfNames(row: Record<string, unknown>): string[] {
  const cfg = parseRoleConfigFromRow(row);
  if (!cfg) return [];
  const role = ibrVrRowRole(row).trim().toUpperCase();
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: unknown) => {
    const name = String(raw ?? '').trim();
    if (!name) return;
    const key = physicalIfaceKey(name);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(name);
  };

  const inv = cfg._towerHubInventory as { wan?: Array<{ ifName?: unknown }> } | undefined;
  const invWans = Array.isArray(inv?.wan) ? inv!.wan! : [];
  if (role === 'HUB_PE' || (!role && invWans.length > 0)) {
    for (const item of invWans) push(item?.ifName);
    if (out.length > 0) return out;
  }

  const pe = cfg.pe as Record<string, unknown> | undefined;
  const pePub = pe?.publicConfig as Record<string, unknown> | undefined;
  if (role === 'HUB_PE' || role === 'SPOKE_PE' || role === 'PE') {
    push(pePub?.wanName ?? pePub?.wanDev ?? pe?.wanName ?? pe?.wanDev);
    return out;
  }

  const ce = cfg.ce as Record<string, unknown> | undefined;
  const cePub = ce?.publicConfig as Record<string, unknown> | undefined;
  if (role === 'CE') {
    push(cePub?.wanName ?? cePub?.wanDev ?? ce?.wanName ?? ce?.wanDev);
    return out;
  }

  const preset = cfg.ipsec_preset as Record<string, unknown> | undefined;
  if (role === '标准' || role === 'SASE') {
    push(preset?.wan_interface);
    return out;
  }

  // 若未显式标 role 但平台已保存角色元数据，仍严格按元数据字段取，禁止回退到 interfaces[0]
  if (pePub?.wanName || pePub?.wanDev || pe?.wanName || pe?.wanDev) {
    push(pePub?.wanName ?? pePub?.wanDev ?? pe?.wanName ?? pe?.wanDev);
  } else if (cePub?.wanName || cePub?.wanDev || ce?.wanName || ce?.wanDev) {
    push(cePub?.wanName ?? cePub?.wanDev ?? ce?.wanName ?? ce?.wanDev);
  } else if (preset?.wan_interface) {
    push(preset.wan_interface);
  }
  return out;
}

export type VrWanEndpoint = {
  ifName: string;
  ipv4: string;
  ipv6: string;
};

/**
 * 列表 WAN IP 列：严格按平台已保存的角色配置提取 WAN 口名（原生支持 Hub 多 WAN），
 * 再反查 VR3（vr3_info / interfaces）实时地址。未配置角色时返回 []（列表展示「—」）。
 */
export function resolveVrWanEndpoints(row: Record<string, unknown>): VrWanEndpoint[] {
  const wanNames = extractRoleWanIfNames(row);
  if (wanNames.length === 0) return [];
  const ifaces = collectVrPhysicalInterfaces(row);
  return wanNames.map((ifName) => {
    const iface = findVrPhysicalIfaceByName(ifaces, ifName);
    if (!iface) return { ifName, ipv4: '-', ipv6: '-' };
    const rawV4 = cleanEndpointAddr(iface.ipv4_static ?? iface.ip);
    const teleV4 = familiesFromTelemetry(rawV4);
    const v6FromDevice = cleanEndpointAddr(pickIfaceIpv6FromDevice(iface));
    const v6 = v6FromDevice ? filterLinkLocalIpv6(v6FromDevice) || '-' : teleV4.ipv6 || '-';
    return {
      ifName,
      ipv4: teleV4.ipv4 || '-',
      ipv6: v6 || '-',
    };
  });
}

export function vrRowMatchesKeyword(row: Record<string, unknown>, keyword: string): boolean {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return true;
  const id = ibrVrRowId(row).toLowerCase();
  const name = String(row.name || '').toLowerCase();
  const role = ibrVrRowRole(row).toLowerCase();
  return name.includes(kw) || id.includes(kw) || role.includes(kw);
}

export function buildVrRolesMapFromRows(rows: Array<Record<string, unknown>>): Record<string, string> {
  const map: Record<string, string> = {};
  for (const row of rows) {
    const id = ibrVrRowId(row);
    const role = ibrVrRowRole(row);
    if (id && role) map[id] = role;
  }
  return map;
}
