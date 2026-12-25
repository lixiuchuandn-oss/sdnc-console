/**
 * 角色向导在「已有 SRv6 基线 + 存活隧道」时，把向导增量写回 srv6BaselineJson。
 * 不得把生效配置里的隧道贡献（neighbor / SID 路由等）冻进基线。
 */

import { TOWER_HUB_INVENTORY_KEY, isHubInventory } from './srv6.hubInventory';

const IFACE_BUCKETS = [
  'interfaces_GigabitEthernet',
  'subinterfaces_GigabitEthernet',
  'interfaces_lo',
  'interfaces_Tunnel',
  'subinterfaces_Tunnel',
] as const;

const IFACE_ROLE_KEYS = ['ipv4_static', 'ipv6_static', 'vrf', 'status', 'ipv6_nd_proxy'] as const;

const text = (v: unknown) => String(v ?? '').trim();

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const isPublicBgp = (b: Record<string, unknown>) =>
  b.vrf === undefined || b.vrf === null || String(b.vrf).trim() === '' || Number(b.vrf) === 0;

const bgpVrfKey = (b: Record<string, unknown>) => `vrf:${text(b.vrf)}`;

const isPreservedTunnelIpv6Route = (row: Record<string, unknown>): boolean => {
  const vrf = row.vrf;
  if (vrf !== undefined && vrf !== null && String(vrf).trim() !== '' && Number(vrf) !== 0) {
    return true;
  }
  return /^nexthop-vrf/i.test(String(row.via ?? '').trim());
};

const ipv6Dest = (row: Record<string, unknown>) => text(row.destination);

const collectRoleWanDevs = (incoming: Record<string, unknown>): Set<string> => {
  const out = new Set<string>();
  const inv = incoming[TOWER_HUB_INVENTORY_KEY];
  if (isHubInventory(inv)) {
    for (const w of inv.wan) {
      const n = text(w.ifName);
      if (n) out.add(n);
    }
  }
  const pe = incoming.pe && typeof incoming.pe === 'object' ? (incoming.pe as Record<string, unknown>) : {};
  const pub =
    pe.publicConfig && typeof pe.publicConfig === 'object'
      ? (pe.publicConfig as Record<string, unknown>)
      : {};
  const wan = text(pub.wanName || pub.wanDev);
  if (wan) out.add(wan);
  return out;
};

const collectRoleIpv6Dests = (incoming: Record<string, unknown>): Set<string> => {
  const out = new Set<string>();
  const inv = incoming[TOWER_HUB_INVENTORY_KEY];
  if (isHubInventory(inv)) {
    for (const w of inv.wan) {
      const d = text(w.ipv6Dest);
      if (d) out.add(d);
    }
  }
  const pe = incoming.pe && typeof incoming.pe === 'object' ? (incoming.pe as Record<string, unknown>) : {};
  const pub =
    pe.publicConfig && typeof pe.publicConfig === 'object'
      ? (pe.publicConfig as Record<string, unknown>)
      : {};
  const d = text(pub.ipv6Dest);
  if (d) out.add(d);
  return out;
};

const mergeRoleInterfaces = (
  baseline: Record<string, unknown>,
  incoming: Record<string, unknown>,
): void => {
  for (const key of IFACE_BUCKETS) {
    const next = Array.isArray(incoming[key]) ? (incoming[key] as Record<string, unknown>[]) : [];
    if (!next.length) continue;
    const cur = Array.isArray(baseline[key]) ? [...(baseline[key] as Record<string, unknown>[])] : [];
    for (const item of next) {
      const name = text(item?.name);
      if (!name) continue;
      const idx = cur.findIndex((c) => text(c?.name) === name);
      if (idx < 0) {
        const copied: Record<string, unknown> = { name };
        for (const k of IFACE_ROLE_KEYS) {
          if (item[k] !== undefined) copied[k] = item[k];
        }
        cur.push(copied);
        continue;
      }
      const old = cur[idx];
      const merged: Record<string, unknown> = { ...old };
      for (const k of IFACE_ROLE_KEYS) {
        if (item[k] === undefined) continue;
        merged[k] = item[k];
      }
      cur[idx] = merged;
    }
    baseline[key] = cur;
  }
};

const mergeRoleVrfAndLanBgp = (
  baseline: Record<string, unknown>,
  incoming: Record<string, unknown>,
): void => {
  const nextVrf = Array.isArray(incoming.vrf) ? (incoming.vrf as unknown[]).map(Number) : [];
  if (nextVrf.length) {
    const curVrf = Array.isArray(baseline.vrf) ? (baseline.vrf as unknown[]).map(Number) : [];
    const extra = nextVrf.filter((v) => Number.isFinite(v) && !curVrf.includes(v));
    if (extra.length) baseline.vrf = [...curVrf, ...extra];
  }

  const nextBgp = Array.isArray(incoming.bgp) ? (incoming.bgp as Record<string, unknown>[]) : [];
  const curBgp = Array.isArray(baseline.bgp) ? [...(baseline.bgp as Record<string, unknown>[])] : [];
  let changed = false;
  for (const b of nextBgp) {
    if (!b || typeof b !== 'object') continue;
    if (isPublicBgp(b)) {
      const pubIdx = curBgp.findIndex((x) => x && typeof x === 'object' && isPublicBgp(x));
      if (
        pubIdx >= 0 &&
        b.router_id != null &&
        text(b.router_id) &&
        text(curBgp[pubIdx].router_id) !== text(b.router_id)
      ) {
        curBgp[pubIdx] = { ...curBgp[pubIdx], router_id: b.router_id };
        changed = true;
      }
      continue;
    }
    const k = bgpVrfKey(b);
    if (!text(b.vrf)) continue;
    const idx = curBgp.findIndex((x) => x && typeof x === 'object' && !isPublicBgp(x) && bgpVrfKey(x) === k);
    if (idx < 0) {
      curBgp.push(clone(b));
      changed = true;
      continue;
    }
    // 已有该 VRF：只回写向导拥有的身份字段，保留基线里的 neighbor（隧道贡献）
    const cur = { ...curBgp[idx] };
    if (b.asn != null && cur.asn !== b.asn) {
      cur.asn = b.asn;
      changed = true;
    }
    if (b.router_id != null && String(cur.router_id ?? '') !== String(b.router_id)) {
      cur.router_id = b.router_id;
      changed = true;
    }
    curBgp[idx] = cur;
  }
  if (changed) baseline.bgp = curBgp;
};

const peLanConfigRows = (pe: Record<string, unknown> | undefined): Record<string, unknown>[] => {
  if (!pe) return [];
  const raw = pe.lanConfig ?? pe.lanConfigs;
  return Array.isArray(raw) ? (raw as Record<string, unknown>[]) : [];
};

const lanVrfKey = (row: Record<string, unknown>) => text(row.vrf);

const unionLanConfigByVrf = (
  cur: Record<string, unknown>[],
  next: Record<string, unknown>[],
): Record<string, unknown>[] => {
  const byVrf = new Map<string, Record<string, unknown>>();
  for (const row of cur) {
    const k = lanVrfKey(row);
    if (k) byVrf.set(k, clone(row));
  }
  for (const row of next) {
    const k = lanVrfKey(row);
    if (!k) continue;
    byVrf.set(k, { ...(byVrf.get(k) || {}), ...clone(row) });
  }
  return [...byVrf.values()];
};

const unionInventoryByKeys = (
  cur: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, unknown> => {
  const curWan = Array.isArray(cur.wan) ? (cur.wan as Record<string, unknown>[]) : [];
  const nextWan = Array.isArray(next.wan) ? (next.wan as Record<string, unknown>[]) : [];
  const wanByIf = new Map<string, Record<string, unknown>>();
  for (const w of curWan) {
    const k = text(w.ifName);
    if (k) wanByIf.set(k, clone(w));
  }
  for (const w of nextWan) {
    const k = text(w.ifName);
    if (!k) continue;
    wanByIf.set(k, { ...(wanByIf.get(k) || {}), ...clone(w) });
  }

  const curLan = Array.isArray(cur.lan) ? (cur.lan as Record<string, unknown>[]) : [];
  const nextLan = Array.isArray(next.lan) ? (next.lan as Record<string, unknown>[]) : [];
  const lanByVrf = new Map<string, Record<string, unknown>>();
  for (const l of curLan) {
    const k = text(l.vrf);
    if (k) lanByVrf.set(k, clone(l));
  }
  for (const l of nextLan) {
    const k = text(l.vrf);
    if (!k) continue;
    lanByVrf.set(k, { ...(lanByVrf.get(k) || {}), ...clone(l) });
  }

  return {
    ...cur,
    ...next,
    wan: [...wanByIf.values()],
    lan: [...lanByVrf.values()],
  };
};

/** 角色向导合并失败（含试图删掉基线已有 Hub WAN/LAN）→ upsert 须非 200 */
export class RoleWizardBaselineMergeError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 409) {
    super(message);
    this.name = 'RoleWizardBaselineMergeError';
    this.statusCode = statusCode;
  }
}

const baselineHubLanVrfs = (baseline: Record<string, unknown>): Set<string> => {
  const out = new Set<string>();
  const pe =
    baseline.pe && typeof baseline.pe === 'object' && !Array.isArray(baseline.pe)
      ? (baseline.pe as Record<string, unknown>)
      : undefined;
  for (const row of peLanConfigRows(pe)) {
    const k = lanVrfKey(row);
    if (k) out.add(k);
  }
  const inv = baseline[TOWER_HUB_INVENTORY_KEY];
  if (isHubInventory(inv)) {
    for (const l of inv.lan) {
      const k = text(l.vrf);
      if (k) out.add(k);
    }
  }
  return out;
};

const baselineHubWanIfNames = (baseline: Record<string, unknown>): Set<string> => {
  const out = new Set<string>();
  const inv = baseline[TOWER_HUB_INVENTORY_KEY];
  if (isHubInventory(inv)) {
    for (const w of inv.wan) {
      const k = text(w.ifName);
      if (k) out.add(k);
    }
  }
  const pe =
    baseline.pe && typeof baseline.pe === 'object' && !Array.isArray(baseline.pe)
      ? (baseline.pe as Record<string, unknown>)
      : undefined;
  const pub =
    pe?.publicConfig && typeof pe.publicConfig === 'object' && !Array.isArray(pe.publicConfig)
      ? (pe.publicConfig as Record<string, unknown>)
      : {};
  const wan = text(pub.wanName || pub.wanDev);
  if (wan) out.add(wan);
  return out;
};

export type RoleWizardBaselineMergeOpts = {
  /**
   * 仍被存活隧道绑定的 Hub LAN VRF。
   * - 传入时：仅这些 VRF 不可删；未绑定残留 LAN 允许从基线剔除
   * - 未传 / 空：失败关闭，仍要求保留基线全部 LAN VRF
   */
  protectLanVrfs?: Set<string>;
  /**
   * 仍被存活隧道绑定的 Hub WAN 口名。
   * - 传入时：仅这些 WAN 不可删；未绑定冗余 WAN 允许从基线剔除
   * - 未传 / 空：失败关闭，仍要求保留基线全部 WAN 口
   */
  protectWanIfNames?: Set<string>;
};

const ifNamesMatch = (a: unknown, b: unknown): boolean => {
  const n = (v: unknown) =>
    String(v ?? '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
  const left = n(a);
  const right = n(b);
  if (!left || !right) return false;
  return left === right || left.replace(/\s/g, '') === right.replace(/\s/g, '');
};

const ifNameIn = (candidate: unknown, names: Iterable<string>): boolean => {
  for (const n of names) {
    if (ifNamesMatch(candidate, n)) return true;
  }
  return false;
};

/** 基线 LAN 口名 → VRF（供隧道绑定口映射） */
export const mapBaselineLanIfToVrf = (baseline: Record<string, unknown>): Map<string, string> => {
  const out = new Map<string, string>();
  const pe =
    baseline.pe && typeof baseline.pe === 'object' && !Array.isArray(baseline.pe)
      ? (baseline.pe as Record<string, unknown>)
      : undefined;
  for (const row of peLanConfigRows(pe)) {
    const vrf = lanVrfKey(row);
    const ifName = text(row.lanName || row.ifName);
    if (vrf && ifName) out.set(ifName, vrf);
  }
  const inv = baseline[TOWER_HUB_INVENTORY_KEY];
  if (isHubInventory(inv)) {
    for (const l of inv.lan) {
      const vrf = text(l.vrf);
      const ifName = text(l.ifName);
      if (vrf && ifName && ![...out.keys()].some((k) => ifNamesMatch(k, ifName))) {
        out.set(ifName, vrf);
      }
    }
  }
  return out;
};

/** 隧道绑定的 LAN 口 → 基线 VRF；解析不到任何绑定时返回 null（调用方失败关闭） */
export const resolveProtectLanVrfsFromBoundIfNames = (
  baseline: Record<string, unknown>,
  boundLanIfNames: Iterable<string>,
): Set<string> | null => {
  const bound = [...boundLanIfNames].map((s) => text(s)).filter(Boolean);
  if (!bound.length) return null;
  const byIf = mapBaselineLanIfToVrf(baseline);
  const out = new Set<string>();
  for (const ifName of bound) {
    for (const [savedIf, vrf] of byIf) {
      if (ifNamesMatch(savedIf, ifName)) out.add(vrf);
    }
  }
  return out.size ? out : null;
};

/**
 * 有存活隧道时禁止提交缩减「仍被隧道绑定」的 Hub WAN/LAN。
 * LAN：若提供 protectLanVrfs，仅保护这些 VRF；未提供则失败关闭保护基线全部 LAN。
 */
export const assertRoleWizardDoesNotDropBaselineHubRows = (
  baseline: Record<string, unknown>,
  incoming: Record<string, unknown>,
  opts?: RoleWizardBaselineMergeOpts,
): void => {
  const allLan = baselineHubLanVrfs(baseline);
  const requiredLan =
    opts?.protectLanVrfs && opts.protectLanVrfs.size
      ? new Set([...opts.protectLanVrfs].filter((v) => allLan.has(v)))
      : allLan;
  const allWan = baselineHubWanIfNames(baseline);
  const requiredWan = new Set<string>();
  if (opts?.protectWanIfNames && opts.protectWanIfNames.size) {
    for (const w of allWan) {
      if (ifNameIn(w, opts.protectWanIfNames)) requiredWan.add(w);
    }
    for (const p of opts.protectWanIfNames) {
      const k = text(p);
      if (k && !ifNameIn(k, requiredWan)) requiredWan.add(k);
    }
  } else {
    for (const w of allWan) requiredWan.add(w);
  }
  if (!requiredLan.size && !requiredWan.size) return;

  const nextPe =
    incoming.pe && typeof incoming.pe === 'object' && !Array.isArray(incoming.pe)
      ? (incoming.pe as Record<string, unknown>)
      : undefined;
  const nextInv = incoming[TOWER_HUB_INVENTORY_KEY];
  const hasLanPayload = Boolean(nextPe && (nextPe.lanConfig != null || nextPe.lanConfigs != null));
  const hasInvPayload = isHubInventory(nextInv);

  if (requiredLan.size && (hasLanPayload || hasInvPayload)) {
    const got = new Set<string>();
    if (hasLanPayload) {
      for (const row of peLanConfigRows(nextPe)) {
        const k = lanVrfKey(row);
        if (k) got.add(k);
      }
    }
    if (hasInvPayload) {
      for (const l of (nextInv as { lan: Array<{ vrf?: unknown }> }).lan) {
        const k = text(l.vrf);
        if (k) got.add(k);
      }
    }
    const missing = [...requiredLan].filter((v) => !got.has(v));
    if (missing.length) {
      throw new RoleWizardBaselineMergeError(
        `已被隧道引用的 LAN VRF 不可删除：${missing.join('、')}。如需调整，请先删除相关隧道。`,
      );
    }
  }

  if (requiredWan.size && hasInvPayload) {
    const got: string[] = [];
    for (const w of (nextInv as { wan: Array<{ ifName?: unknown }> }).wan) {
      const k = text(w.ifName);
      if (k) got.push(k);
    }
    const missing = [...requiredWan].filter((w) => !ifNameIn(w, got));
    if (missing.length) {
      throw new RoleWizardBaselineMergeError(
        `已被隧道引用的 WAN 接口不可删除：${missing.join('、')}。如需调整，请先删除相关隧道。`,
      );
    }
  }
};

/** 向导显式提交 lan 列表时：保留 incoming ∪ protect，丢掉未保护残留 */
const lanConfigKeepingProtected = (
  cur: Record<string, unknown>[],
  next: Record<string, unknown>[],
  protectLanVrfs?: Set<string>,
): Record<string, unknown>[] => {
  if (!protectLanVrfs) return unionLanConfigByVrf(cur, next.length ? next : cur);
  if (!next.length) return unionLanConfigByVrf(cur, cur);
  const byVrf = new Map<string, Record<string, unknown>>();
  for (const row of next) {
    const k = lanVrfKey(row);
    if (k) byVrf.set(k, clone(row));
  }
  for (const row of cur) {
    const k = lanVrfKey(row);
    if (k && protectLanVrfs.has(k) && !byVrf.has(k)) byVrf.set(k, clone(row));
  }
  return [...byVrf.values()];
};

const inventoryKeepingProtected = (
  cur: Record<string, unknown>,
  next: Record<string, unknown>,
  protectLanVrfs?: Set<string>,
  protectWanIfNames?: Set<string>,
): Record<string, unknown> => {
  if (!protectLanVrfs && !protectWanIfNames) return unionInventoryByKeys(cur, next);
  const united = unionInventoryByKeys(cur, next);
  const result: Record<string, unknown> = { ...united };

  if (protectLanVrfs) {
    const nextLan = Array.isArray(next.lan) ? (next.lan as Record<string, unknown>[]) : [];
    const curLan = Array.isArray(cur.lan) ? (cur.lan as Record<string, unknown>[]) : [];
    const byVrf = new Map<string, Record<string, unknown>>();
    for (const l of nextLan) {
      const k = text(l.vrf);
      if (k) byVrf.set(k, clone(l));
    }
    for (const l of curLan) {
      const k = text(l.vrf);
      if (k && protectLanVrfs.has(k) && !byVrf.has(k)) byVrf.set(k, clone(l));
    }
    result.lan = [...byVrf.values()];
  }

  if (protectWanIfNames) {
    const nextWan = Array.isArray(next.wan) ? (next.wan as Record<string, unknown>[]) : [];
    const curWan = Array.isArray(cur.wan) ? (cur.wan as Record<string, unknown>[]) : [];
    if (nextWan.length) {
      const wanRows: Record<string, unknown>[] = [];
      for (const w of nextWan) {
        const k = text(w.ifName);
        if (k) wanRows.push(clone(w));
      }
      for (const w of curWan) {
        const k = text(w.ifName);
        if (k && ifNameIn(k, protectWanIfNames) && !wanRows.some((x) => ifNamesMatch(x.ifName, k))) {
          wanRows.push(clone(w));
        }
      }
      result.wan = wanRows;
    }
  }

  return result;
};

/** 按 keepWanIfs 剔除基线中未保留的未绑定 WAN 接口 / 静态路由 / ND 代答 */
const pruneBaselineUnboundWan = (
  baseline: Record<string, unknown>,
  keepWanIfs: Set<string>,
  prevWanRows: Record<string, unknown>[],
): void => {
  const pe =
    baseline.pe && typeof baseline.pe === 'object' && !Array.isArray(baseline.pe)
      ? (baseline.pe as Record<string, unknown>)
      : undefined;
  const pub =
    pe?.publicConfig && typeof pe.publicConfig === 'object' && !Array.isArray(pe.publicConfig)
      ? (pe.publicConfig as Record<string, unknown>)
      : undefined;

  const droppedNames: string[] = [];
  const addDropped = (raw: unknown) => {
    const n = text(raw);
    if (!n || ifNameIn(n, keepWanIfs) || ifNameIn(n, droppedNames)) return;
    droppedNames.push(n);
  };
  prevWanRows.forEach((w) => addDropped(w.ifName));
  if (Array.isArray(pub?.wanNdProxyIfNames)) {
    (pub!.wanNdProxyIfNames as unknown[]).forEach((n) => addDropped(n));
  }
  if (!droppedNames.length) return;

  for (const key of IFACE_BUCKETS) {
    if (key === 'interfaces_lo') continue;
    const arr = Array.isArray(baseline[key]) ? (baseline[key] as Record<string, unknown>[]) : [];
    if (!arr.length) continue;
    baseline[key] = arr.filter((it) => {
      const v = it?.vrf;
      const hasVrf = v !== undefined && v !== null && String(v).trim() !== '' && Number(v) !== 0;
      if (hasVrf) return true;
      return !ifNameIn(it?.name, droppedNames);
    });
  }

  if (Array.isArray(baseline.ipv4_route)) {
    baseline.ipv4_route = (baseline.ipv4_route as Record<string, unknown>[]).filter(
      (r) => !r || typeof r !== 'object' || !ifNameIn(r.dev, droppedNames),
    );
  }

  const droppedDests = new Set(
    prevWanRows
      .filter((w) => ifNameIn(w.ifName, droppedNames))
      .map((w) => text(w.ipv6Dest))
      .filter(Boolean),
  );
  if (Array.isArray(baseline.ipv6_route)) {
    const keptDests = new Set<string>();
    const inv = baseline[TOWER_HUB_INVENTORY_KEY];
    if (isHubInventory(inv)) {
      inv.wan.forEach((w) => {
        if (ifNameIn(w.ifName, keepWanIfs) && text(w.ipv6Dest)) keptDests.add(text(w.ipv6Dest));
      });
    }
    baseline.ipv6_route = (baseline.ipv6_route as Record<string, unknown>[]).filter((r) => {
      if (!r || typeof r !== 'object' || isPreservedTunnelIpv6Route(r)) return true;
      const routeDev = text(r.dev);
      if (routeDev) {
        return !ifNameIn(routeDev, droppedNames);
      }
      if (!droppedDests.size) return true;
      const dest = ipv6Dest(r);
      if (!dest || !droppedDests.has(dest)) return true;
      return keptDests.has(dest);
    });
  }

  if (pub && Array.isArray(pub.wanNdProxyIfNames)) {
    pub.wanNdProxyIfNames = (pub.wanNdProxyIfNames as unknown[]).filter(
      (n) => !ifNameIn(n, droppedNames),
    );
  }
};

/** 按 keepVrfs 剔除基线中未保留的 LAN VRF / BGP / 接口 */
const pruneBaselineUnboundLan = (
  baseline: Record<string, unknown>,
  keepVrfs: Set<string>,
): void => {
  if (Array.isArray(baseline.vrf)) {
    baseline.vrf = (baseline.vrf as unknown[])
      .map(Number)
      .filter((v) => Number.isFinite(v) && keepVrfs.has(String(v)));
  }
  if (Array.isArray(baseline.bgp)) {
    baseline.bgp = (baseline.bgp as Record<string, unknown>[]).filter(
      (b) => isPublicBgp(b) || keepVrfs.has(text(b.vrf)),
    );
  }
  for (const key of IFACE_BUCKETS) {
    const arr = Array.isArray(baseline[key]) ? (baseline[key] as Record<string, unknown>[]) : [];
    if (!arr.length) continue;
    baseline[key] = arr.filter((it) => {
      const v = it?.vrf;
      if (v === undefined || v === null || String(v).trim() === '' || Number(v) === 0) return true;
      return keepVrfs.has(text(v));
    });
  }
};

const mergeRolePeAndInventory = (
  baseline: Record<string, unknown>,
  incoming: Record<string, unknown>,
  opts?: RoleWizardBaselineMergeOpts,
): void => {
  const protect = opts?.protectLanVrfs;
  const protectWan = opts?.protectWanIfNames;
  const curInvBefore = baseline[TOWER_HUB_INVENTORY_KEY];
  const prevWanRows = isHubInventory(curInvBefore)
    ? (curInvBefore.wan as unknown as Record<string, unknown>[])
    : [];
  if (incoming.pe && typeof incoming.pe === 'object' && !Array.isArray(incoming.pe)) {
    const curPe =
      baseline.pe && typeof baseline.pe === 'object' && !Array.isArray(baseline.pe)
        ? { ...(baseline.pe as Record<string, unknown>) }
        : {};
    const nextPe = incoming.pe as Record<string, unknown>;
    const curPub =
      curPe.publicConfig && typeof curPe.publicConfig === 'object' && !Array.isArray(curPe.publicConfig)
        ? { ...(curPe.publicConfig as Record<string, unknown>) }
        : {};
    const nextPub =
      nextPe.publicConfig && typeof nextPe.publicConfig === 'object' && !Array.isArray(nextPe.publicConfig)
        ? (nextPe.publicConfig as Record<string, unknown>)
        : {};
    const curLan = peLanConfigRows(curPe);
    const nextLan = peLanConfigRows(nextPe);
    const nextPeRest = { ...nextPe };
    delete nextPeRest.lanConfig;
    delete nextPeRest.lanConfigs;
    const hasLanPayload = nextPe.lanConfig != null || nextPe.lanConfigs != null;
    baseline.pe = {
      ...curPe,
      ...nextPeRest,
      publicConfig: { ...curPub, ...nextPub },
      lanConfig: hasLanPayload
        ? lanConfigKeepingProtected(curLan, nextLan, protect)
        : unionLanConfigByVrf(curLan, curLan),
    };
  }

  const inv = incoming[TOWER_HUB_INVENTORY_KEY];
  if (isHubInventory(inv)) {
    const curInv = baseline[TOWER_HUB_INVENTORY_KEY];
    baseline[TOWER_HUB_INVENTORY_KEY] = isHubInventory(curInv)
      ? inventoryKeepingProtected(
          curInv as unknown as Record<string, unknown>,
          inv as unknown as Record<string, unknown>,
          protect,
          protectWan,
        )
      : clone(inv);
  }

  if (incoming.role != null) baseline.role = incoming.role;
  if (incoming.segment_routing_srv6 && typeof incoming.segment_routing_srv6 === 'object') {
    baseline.segment_routing_srv6 = clone(incoming.segment_routing_srv6);
  }

  if (protect) {
    // keep = 仍绑定 ∪ 向导 lanConfig；不要用 inventory 回填，避免残留 LAN 把自己保活
    const keep = new Set<string>(protect);
    const incomingPe =
      incoming.pe && typeof incoming.pe === 'object' && !Array.isArray(incoming.pe)
        ? (incoming.pe as Record<string, unknown>)
        : undefined;
    for (const row of peLanConfigRows(incomingPe)) {
      const k = lanVrfKey(row);
      if (k) keep.add(k);
    }
    const pe =
      baseline.pe && typeof baseline.pe === 'object' && !Array.isArray(baseline.pe)
        ? (baseline.pe as Record<string, unknown>)
        : undefined;
    if (pe) {
      const lan = peLanConfigRows(pe).filter((row) => {
        const k = lanVrfKey(row);
        return !k || keep.has(k);
      });
      pe.lanConfig = lan;
      delete pe.lanConfigs;
      baseline.pe = pe;
    }
    const invKeep = baseline[TOWER_HUB_INVENTORY_KEY];
    if (isHubInventory(invKeep)) {
      invKeep.lan = invKeep.lan.filter((l) => {
        const k = text(l.vrf);
        return !k || keep.has(k);
      });
    }
    pruneBaselineUnboundLan(baseline, keep);
  }

  if (protectWan && isHubInventory(inv)) {
    const keepWan = new Set<string>(protectWan);
    inv.wan.forEach((w) => {
      const k = text(w.ifName);
      if (k) keepWan.add(k);
    });
    const invKeep = baseline[TOWER_HUB_INVENTORY_KEY];
    if (isHubInventory(invKeep)) {
      invKeep.wan = invKeep.wan.filter((w) => !text(w.ifName) || ifNameIn(w.ifName, keepWan));
    }
    pruneBaselineUnboundWan(baseline, keepWan, prevWanRows);
  }
};

const mergeRoleRoutes = (
  baseline: Record<string, unknown>,
  incoming: Record<string, unknown>,
): void => {
  const roleDevs = collectRoleWanDevs(incoming);
  if (Array.isArray(incoming.ipv4_route) && roleDevs.size) {
    const incomingV4 = incoming.ipv4_route.filter(
      (r): r is Record<string, unknown> => !!r && typeof r === 'object' && !Array.isArray(r),
    );
    const fromIncoming = incomingV4.filter((r) => {
      const dev = text(r.dev);
      return !dev || roleDevs.has(dev);
    });
    const keep = Array.isArray(baseline.ipv4_route)
      ? (baseline.ipv4_route as unknown[]).filter((r) => {
          if (!r || typeof r !== 'object' || Array.isArray(r)) return true;
          const dev = text((r as Record<string, unknown>).dev);
          return !dev || !roleDevs.has(dev);
        })
      : [];
    baseline.ipv4_route = [...keep, ...fromIncoming];
  }

  const roleDests = collectRoleIpv6Dests(incoming);
  if (Array.isArray(incoming.ipv6_route) && roleDests.size) {
    const incomingV6 = incoming.ipv6_route.filter(
      (r): r is Record<string, unknown> => !!r && typeof r === 'object' && !Array.isArray(r),
    );
    const fromIncoming = incomingV6.filter(
      (r) => !isPreservedTunnelIpv6Route(r) && roleDests.has(ipv6Dest(r)),
    );
    const keep = Array.isArray(baseline.ipv6_route)
      ? (baseline.ipv6_route as unknown[]).filter((r) => {
          if (!r || typeof r !== 'object' || Array.isArray(r)) return true;
          const row = r as Record<string, unknown>;
          if (isPreservedTunnelIpv6Route(row)) return true;
          return !roleDests.has(ipv6Dest(row));
        })
      : [];
    // 去重：多 WAN 行同目的/同网关且同出接口（或均无 dev）只保留一条（也清理历史重复）
    const seen6 = new Set<string>();
    baseline.ipv6_route = [...keep, ...fromIncoming].filter((r) => {
      if (!r || typeof r !== 'object' || Array.isArray(r)) return true;
      const row = r as Record<string, unknown>;
      const key = `${ipv6Dest(row)}|${text(row.via)}|${text(row.dev)}|${text(row.vrf)}`;
      if (seen6.has(key)) return false;
      seen6.add(key);
      return true;
    });
  }
};

/**
 * 将角色向导提交的增量合并进 SRv6 向导基线（不覆盖隧道贡献字段）。
 * 调用方须先保证 baseline 可解析；默认拒绝缩减已有 Hub WAN/LAN。
 * 传入 protectLanVrfs 时，允许删除未被隧道绑定的残留 LAN。
 */
export const mergeRoleWizardIntentIntoBaseline = (
  baseline: Record<string, unknown>,
  incoming: Record<string, unknown>,
  opts?: RoleWizardBaselineMergeOpts,
): Record<string, unknown> => {
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
    throw new RoleWizardBaselineMergeError('SRv6 基线无效，无法合并角色向导增量', 500);
  }
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    throw new RoleWizardBaselineMergeError('角色向导提交配置无效', 400);
  }
  assertRoleWizardDoesNotDropBaselineHubRows(baseline, incoming, opts);
  const next = clone(baseline);
  mergeRoleInterfaces(next, incoming);
  mergeRoleVrfAndLanBgp(next, incoming);
  mergeRolePeAndInventory(next, incoming, opts);
  mergeRoleRoutes(next, incoming);
  return next;
};
