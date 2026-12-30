import { extractVrRoleWanName, resolveVrWanIp } from './ipsec';

describe('ipsec WAN IP resolution (no interfaces[0] fallback)', () => {
  const extendedMulti = {
    interfaces: [
      { name: 'GigabitEthernet 0/7/0', ipv4_static: '12.1.1.1/24' },
      { name: 'GigabitEthernet 0/8/0', ipv4_static: '10.16.163.189/29' },
      { name: 'GigabitEthernet0/a/0', ipv4_static: '10.16.163.179/29' },
    ],
  };

  it('resolves non-first PCI interface via explicit wanName (spaced/hex normalized)', () => {
    expect(
      resolveVrWanIp({
        extendedData: extendedMulti,
        wanName: 'GigabitEthernet 0/A/0',
      }),
    ).toBe('10.16.163.179');
  });

  it('searches interfaces_* buckets when interfaces array is absent', () => {
    expect(
      resolveVrWanIp({
        extendedData: {
          interfaces_GigabitEthernet: [
            { name: 'GigabitEthernet 0/7/0', ipv4_static: '192.168.1.1/24' },
            { name: 'GigabitEthernet0/a/0', ipv4_static: '203.0.113.10/24' },
          ],
        },
        wanName: 'GigabitEthernet 0/a/0',
      }),
    ).toBe('203.0.113.10');
  });

  it('resolves WAN name from saved role metadata across all roles', () => {
    expect(
      extractVrRoleWanName({
        role: '标准',
        ipsec_preset: { wan_interface: 'GigabitEthernet 0/8/0' },
      }),
    ).toBe('GigabitEthernet 0/8/0');
    expect(
      extractVrRoleWanName({
        role: 'SASE',
        ipsec_preset: { wan_interface: 'GigabitEthernet 0/a/0' },
      }),
    ).toBe('GigabitEthernet 0/a/0');
    expect(
      extractVrRoleWanName({
        role: 'SPOKE_PE',
        pe: { publicConfig: { wanName: 'GigabitEthernet 0/8/0' } },
      }),
    ).toBe('GigabitEthernet 0/8/0');
    expect(
      extractVrRoleWanName({
        role: 'CE',
        ce: { publicConfig: { wanName: 'GigabitEthernet 0/8/0' } },
      }),
    ).toBe('GigabitEthernet 0/8/0');
    expect(
      extractVrRoleWanName({
        role: 'HUB_PE',
        _towerHubInventory: { wan: [{ ifName: 'GigabitEthernet 0/a/0' }] },
      }),
    ).toBe('GigabitEthernet 0/a/0');
  });

  it('does not let stale _towerHubInventory override an explicit CE role', () => {
    expect(
      resolveVrWanIp({
        extendedData: extendedMulti,
        vrConfig: {
          role: 'CE',
          _towerHubInventory: { wan: [{ ifName: 'GigabitEthernet 0/a/0' }] },
          ce: { publicConfig: { wanName: 'GigabitEthernet 0/8/0' } },
        },
      }),
    ).toBe('10.16.163.189');
  });

  it('uses explicit fallbackIp (stripped of CIDR) when VR has no role metadata', () => {
    expect(
      resolveVrWanIp({
        extendedData: extendedMulti,
        vrConfig: {},
        fallbackIp: '198.51.100.22/24',
      }),
    ).toBe('198.51.100.22');
  });

  it('returns empty string instead of guessing interfaces[0] when unconfigured', () => {
    expect(
      resolveVrWanIp({
        extendedData: extendedMulti,
        vrConfig: {},
      }),
    ).toBe('');
  });
});
