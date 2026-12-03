import React from 'react';
import { Skeleton, Tag } from 'antd';
import { ibrVrRowId, ibrVrRowRole } from '../lib/ibrVrCatalog';
import { pickPrimaryIpv4Cidr } from './vrIpv4Utils';
import { filterLinkLocalIpv6 } from './vrIpv6Utils';

export function getVrHealthStatusKey(raw: unknown): 'running' | 'warning' | 'stopped' | 'unknown' {
  const v = String(raw || '').toLowerCase();
  if (['healthy', 'running', 'ok', 'online', 'active'].includes(v)) return 'running';
  if (['warning', 'degraded'].includes(v)) return 'warning';
  if (['error', 'failed', 'unhealthy', 'offline', 'stopped'].includes(v)) return 'stopped';
  return 'unknown';
}

export function matchVrListRoleFilter(role: string | undefined, filter: string): boolean {
  const r = String(role || '').trim();
  if (filter === '未设置') return !r;
  if (filter === 'PE') return r === 'PE' || r === 'SPOKE_PE' || r === 'HUB_PE';
  return r === filter;
}

export function normalizeVrRoleLabel(role: string): string {
  if (role === 'SPOKE_PE') return 'Spoke PE';
  if (role === 'HUB_PE') return 'Hub PE';
  return role || '未设置';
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

/**
 * WAN 地址以设备 PaaS 身份为准（net_overview / wan_pci），不要用口名排序猜第一块 GE。
 * 身份尚未拉到或未初始化时返回 null，列表显示「—」，避免把 LAN 画成 WAN。
 */
export function resolveVrWanEndpoint(row: Record<string, unknown>): { ipv4: string; ipv6: string } | null {
  const identity = (row.paasNicIdentity || null) as
    | { wan?: { name?: string; ipv4?: string; ipv6?: string } }
    | null;
  const ov = (row.net_overview || null) as { wan?: { name?: string; ip?: string } } | null;
  if (!identity?.wan && !ov?.wan) return null;
  const tele = familiesFromTelemetry(cleanEndpointAddr(identity?.wan?.ipv4 || ov?.wan?.ip));
  const ipv6Extra = familiesFromTelemetry(cleanEndpointAddr(identity?.wan?.ipv6)).ipv6;
  // 遥测为 '-' 时保持空，不用 VR2/VR3 或已保存角色地址回填。
  return { ipv4: tele.ipv4 || '-', ipv6: tele.ipv6 || ipv6Extra || '-' };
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
