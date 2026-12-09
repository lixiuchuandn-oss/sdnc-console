import { lockedWanFieldChanges } from './peWizardReferencedPatch';
import {
  isHubPublicAsnLocked,
  isLanVrfBgpLocked,
  lockedIpv4Fill,
  normalizeIfaceNameLoose,
  shouldClearIpOnMissingIface,
  vr3AddressWrite,
  wanRowsForLockCheck,
} from './wizardLockRules';

const spokeSavedCfg = {
  role: 'SPOKE_PE',
  pe: {
    publicConfig: { wanName: 'GigabitEthernet 0/7/0', wanIpv4: '30.1.1.100/24', wanIpv6: '2300::100/64' },
    lanConfig: [{ vrf: 10002, lanName: 'GigabitEthernet 0/8/0', ipv4: '32.1.1.3/24' }],
  },
};

describe('wizardLockRules', () => {
  describe('Spoke 放行：未改 WAN 不应报“不可删除”', () => {
    it('Spoke 用 wanDev 组 WAN 行，未改动时无锁定冲突', () => {
      const rows = wanRowsForLockCheck(false, undefined, 'GigabitEthernet 0/7/0');
      expect(rows).toEqual([{ ifName: 'GigabitEthernet 0/7/0' }]);
      expect(lockedWanFieldChanges(spokeSavedCfg, rows as any)).toEqual([]);
    });

    it('Spoke 口名仅空格差异也放行', () => {
      const rows = wanRowsForLockCheck(false, undefined, 'GigabitEthernet0/7/0');
      expect(lockedWanFieldChanges(spokeSavedCfg, rows as any)).toEqual([]);
    });

    it('回归：旧逻辑读 hubWanInventory（Spoke 为空）会误报', () => {
      expect(lockedWanFieldChanges(spokeSavedCfg, [] as any)).toEqual([
        'WAN GigabitEthernet 0/7/0：不可删除（已被隧道引用）',
      ]);
    });

    it('Spoke wanDev 为空时返回空行（交由锁定校验拦截）', () => {
      expect(wanRowsForLockCheck(false, [{ ifName: 'x' }], '')).toEqual([]);
    });

    it('Hub 仍使用多 WAN inventory，并透传 ipv6（空时不附带键）', () => {
      expect(wanRowsForLockCheck(true, [{ ifName: ' ge0 ' }, { ifName: 'ge1', ipv6: ' 2500::100/64 ' }], 'ignored')).toEqual([
        { ifName: 'ge0' },
        { ifName: 'ge1', ipv6: '2500::100/64' },
      ]);
      expect(wanRowsForLockCheck(false, undefined, 'ge0', '2200::100/64')).toEqual([
        { ifName: 'ge0', ipv6: '2200::100/64' },
      ]);
    });
  });

  describe('Hub 公网 ASN 锁定', () => {
    it('被隧道引用即锁定，未引用不锁', () => {
      expect(isHubPublicAsnLocked(true)).toBe(true);
      expect(isHubPublicAsnLocked(false)).toBe(false);
    });
  });

  describe('同 VRF 锁 BGP', () => {
    const locked = new Set(['10002']);
    it('Hub：与被引用 LAN 同 VRF 的 LAN #2 也锁 BGP 字段', () => {
      expect(isLanVrfBgpLocked(true, true, 10002, locked)).toBe(true);
      expect(isLanVrfBgpLocked(true, true, '10002', locked)).toBe(true);
    });
    it('Hub：其它 VRF / 新行（空 VRF）不锁', () => {
      expect(isLanVrfBgpLocked(true, true, 10003, locked)).toBe(false);
      expect(isLanVrfBgpLocked(true, true, '', locked)).toBe(false);
      expect(isLanVrfBgpLocked(true, true, undefined, locked)).toBe(false);
    });
    it('Spoke 被引用时全锁；未被引用都不锁', () => {
      expect(isLanVrfBgpLocked(true, false, 99999, locked)).toBe(true);
      expect(isLanVrfBgpLocked(false, true, 10002, locked)).toBe(false);
      expect(isLanVrfBgpLocked(false, false, 10002, locked)).toBe(false);
    });
  });

  describe('回填不清空', () => {
    it('设备回读找不到口：锁定字段不清空，未锁定才清空', () => {
      expect(shouldClearIpOnMissingIface(true, true)).toBe(false);
      expect(shouldClearIpOnMissingIface(true, false)).toBe(true);
      expect(shouldClearIpOnMissingIface(false, false)).toBe(false);
    });
    it('锁定 IPv4：已有值不覆盖，空值用设备主地址补', () => {
      expect(lockedIpv4Fill('23.1.1.3/24', '9.9.9.9/24')).toBeUndefined();
      expect(lockedIpv4Fill('', '23.1.1.3/24')).toBe('23.1.1.3/24');
      expect(lockedIpv4Fill(undefined, ' 34.1.1.3/24 ')).toBe('34.1.1.3/24');
      expect(lockedIpv4Fill('', '')).toBeUndefined();
    });
  });

  describe('VR3 空地址不覆盖已保存口', () => {
    it('同一块已保存口、VR3 无地址时保留表单值', () => {
      expect(
        vr3AddressWrite({
          current: '32.1.1.2/24',
          deviceValue: null,
          selectedIface: 'GigabitEthernet0/8/0',
          savedIface: 'GigabitEthernet 0/8/0',
        }),
      ).toEqual({ action: 'keep' });
    });

    it('VR3 有地址时写入设备地址', () => {
      expect(
        vr3AddressWrite({
          current: '32.1.1.2/24',
          deviceValue: '32.1.1.9/24',
          selectedIface: 'GigabitEthernet 0/8/0',
          savedIface: 'GigabitEthernet 0/8/0',
        }),
      ).toEqual({ action: 'set', value: '32.1.1.9/24' });
    });

    it('换到另一块口且 VR3 无地址时清空，避免旧地址套到新口', () => {
      expect(
        vr3AddressWrite({
          current: '32.1.1.2/24',
          deviceValue: '',
          selectedIface: 'GigabitEthernet 0/7/0',
          savedIface: 'GigabitEthernet 0/8/0',
        }),
      ).toEqual({ action: 'set', value: '' });
    });

    it('接口名忽略空格匹配（避免找不到口而清空）', () => {
      expect(normalizeIfaceNameLoose('GigabitEthernet 0/7/0')).toBe(normalizeIfaceNameLoose('gigabitethernet0/7/0'));
    });
  });
});
