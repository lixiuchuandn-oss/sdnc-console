/**
 * 角色向导：被 SRv6 隧道引用时的锁定 / 回填规则（纯函数，供 PE/CE 向导与单测共用）。
 */

const text = (v: unknown): string => String(v ?? '').trim();

/** 锁定校验用的 WAN 行：Hub 用多 WAN inventory；Spoke 只有单 WAN（wanDev） */
export const wanRowsForLockCheck = (
  isHubPe: boolean,
  hubWanInventory: Array<{ ifName?: unknown; ipv6?: unknown }> | undefined,
  wanDev: unknown,
  wanIpv6?: unknown,
): Array<{ ifName: string; ipv6?: string }> => {
  if (isHubPe) {
    return (hubWanInventory || []).map((r) => {
      const ipv6 = text(r?.ipv6);
      return ipv6 ? { ifName: text(r?.ifName), ipv6 } : { ifName: text(r?.ifName) };
    });
  }
  const dev = text(wanDev);
  if (!dev) return [];
  const ipv6 = text(wanIpv6);
  return [ipv6 ? { ifName: dev, ipv6 } : { ifName: dev }];
};

/**
 * LAN 行 BGP 字段（VRF/ASN/Router-ID/RD/RT）是否锁定。
 * 同 VRF 共用 BGP 参数：VRF 被隧道引用即锁；Spoke 被引用时全锁。LAN 口/IP 另按绑定判断。
 */
export const isLanVrfBgpLocked = (
  tunnelReferenced: boolean,
  isHubPe: boolean,
  vrf: unknown,
  lockedVrfs: Set<string>,
): boolean => {
  if (!tunnelReferenced) return false;
  if (!isHubPe) return true;
  const v = text(vrf);
  return Boolean(v) && lockedVrfs.has(v);
};

/** Hub 公网 BGP ASN：被隧道引用即锁（与 Spoke 一致） */
export const isHubPublicAsnLocked = (tunnelReferenced: boolean): boolean => tunnelReferenced;

/** 设备回读找不到接口时是否清空地址：锁定的字段不清空 */
export const shouldClearIpOnMissingIface = (force: boolean, locked: boolean): boolean => force && !locked;

/**
 * 锁定的 IPv4：仅当前为空时用设备主地址回填，已有值不覆盖。
 * 返回需要写入的值；undefined 表示不动。
 */
export const lockedIpv4Fill = (current: unknown, deviceV4: unknown): string | undefined => {
  if (text(current)) return undefined;
  const v = text(deviceV4);
  return v || undefined;
};

/** 接口名比较：忽略所有空白与大小写（GigabitEthernet 0/7/0 == GigabitEthernet0/7/0） */
export const normalizeIfaceNameLoose = (s: unknown): string => text(s).replace(/\s+/g, '').toLowerCase();

export type Vr3AddressWrite = { action: 'keep' } | { action: 'set'; value: string };

/**
 * VR3 地址回填。设备有地址就写入。
 * 设备地址为空时：还停在已保存的那块口上则保留表单值；换成另一块口才清空。
 */
export const vr3AddressWrite = (args: {
  current: unknown;
  deviceValue: unknown;
  selectedIface: unknown;
  savedIface: unknown;
}): Vr3AddressWrite => {
  const device = text(args.deviceValue);
  if (device) return { action: 'set', value: device };
  const selected = normalizeIfaceNameLoose(args.selectedIface);
  const saved = normalizeIfaceNameLoose(args.savedIface);
  const sameSaved = Boolean(selected) && Boolean(saved) && selected === saved;
  if (sameSaved || !text(args.current)) return { action: 'keep' };
  return { action: 'set', value: '' };
};
