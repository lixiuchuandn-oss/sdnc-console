import {
  collectVrPhysicalInterfaces,
  findVrPhysicalIfaceByName,
  resolveVrWanEndpoints,
} from './vrListDisplay';

describe('collectVrPhysicalInterfaces', () => {
  const ge70 = {
    name: 'GigabitEthernet 0/7/0',
    receivePacketsPerSecond: 4,
    receiveRateBps: 566,
    transmitPacketsPerSecond: 0,
    transmitRateBps: 0,
  };
  const ge80 = {
    name: 'GigabitEthernet 0/8/0',
    receivePacketsPerSecond: 4,
    receiveRateBps: 402,
    transmitPacketsPerSecond: 0,
    transmitRateBps: 0,
  };

  it('keeps one copy when the list row spreads VR3 and also keeps vr3_info', () => {
    const extended = { interfaces: [ge70, ge80] };
    const row = { ...extended, vr3_info: extended };
    const names = collectVrPhysicalInterfaces(row).map((iface) => iface.name);
    expect(names).toEqual(['GigabitEthernet 0/7/0', 'GigabitEthernet 0/8/0']);
    const rxPps = collectVrPhysicalInterfaces(row).reduce(
      (sum, iface) => sum + Number(iface.receivePacketsPerSecond || 0),
      0,
    );
    expect(rxPps).toBe(8);
  });

  it('treats spaced and compact interface names as the same port', () => {
    const row = {
      interfaces: [{ name: 'GigabitEthernet 0/7/0', ipv4_static: '20.1.1.100/24' }],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet0/7/0', receivePacketsPerSecond: 4, receiveRateBps: 566 },
      ],
    };
    const ifaces = collectVrPhysicalInterfaces(row);
    expect(ifaces).toHaveLength(1);
    expect(ifaces[0].ipv4_static).toBe('20.1.1.100/24');
    expect(ifaces[0].receiveRateBps).toBe(566);
  });

  it('drops non-physical interfaces', () => {
    const row = {
      interfaces: [
        { name: 'Loopback 1', receivePacketsPerSecond: 9 },
        { name: 'GigabitEthernet 0/7/0', receivePacketsPerSecond: 1 },
      ],
    };
    expect(collectVrPhysicalInterfaces(row).map((iface) => iface.name)).toEqual([
      'GigabitEthernet 0/7/0',
    ]);
  });
});

describe('findVrPhysicalIfaceByName', () => {
  it('matches hex and spaced interface names', () => {
    const hit = findVrPhysicalIfaceByName(
      [{ name: 'GigabitEthernet0/a/0', ipv4_static: '10.16.163.179/29' }],
      'GigabitEthernet 0/A/0',
    );
    expect(hit?.ipv4_static).toBe('10.16.163.179/29');
  });
});

describe('resolveVrWanEndpoints', () => {
  const baseIfaces = [
    { name: 'GigabitEthernet 0/7/0', ipv4_static: '12.1.1.1/24' },
    { name: 'GigabitEthernet 0/8/0', ipv4_static: '11.1.1.11/24', ipv6_static: '240e::1/64' },
    { name: 'GigabitEthernet0/a/0', ipv4_static: '10.16.163.179/29', ipv6_static: '240e::a/64' },
  ];

  it('returns empty list when device has no role configuration', () => {
    expect(resolveVrWanEndpoints({ interfaces: baseIfaces })).toEqual([]);
  });

  it('resolves SPOKE_PE WAN from saved role config and VR3 interfaces', () => {
    const out = resolveVrWanEndpoints({
      role: 'SPOKE_PE',
      vr3_info: { interfaces: baseIfaces },
      vr_tower_vrctl: {
        config_json: JSON.stringify({
          pe: { publicConfig: { wanName: 'GigabitEthernet 0/8/0' } },
        }),
      },
    });
    expect(out).toEqual([
      { ifName: 'GigabitEthernet 0/8/0', ipv4: '11.1.1.11/24', ipv6: '240e::1/64' },
    ]);
  });

  it('resolves CE WAN from ce.publicConfig.wanName', () => {
    const out = resolveVrWanEndpoints({
      role: 'CE',
      vr3_info: { interfaces: baseIfaces },
      vr_tower_vrctl: {
        config_json: JSON.stringify({
          ce: { publicConfig: { wanName: 'GigabitEthernet 0/7/0' } },
        }),
      },
    });
    expect(out).toEqual([
      { ifName: 'GigabitEthernet 0/7/0', ipv4: '12.1.1.1/24', ipv6: '-' },
    ]);
  });

  it('resolves 标准 / SASE WAN from ipsec_preset.wan_interface', () => {
    const out = resolveVrWanEndpoints({
      role: 'SASE',
      vr3_info: { interfaces: baseIfaces },
      vr_tower_vrctl: {
        config_json: JSON.stringify({
          ipsec_preset: { wan_interface: 'GigabitEthernet 0/a/0' },
        }),
      },
    });
    expect(out).toEqual([
      { ifName: 'GigabitEthernet 0/a/0', ipv4: '10.16.163.179/29', ipv6: '240e::a/64' },
    ]);
  });

  it('resolves multiple WANs for HUB_PE via _towerHubInventory.wan', () => {
    const out = resolveVrWanEndpoints({
      role: 'HUB_PE',
      vr3_info: { interfaces: baseIfaces },
      vr_tower_vrctl: {
        config_json: JSON.stringify({
          _towerHubInventory: {
            wan: [
              { ifName: 'GigabitEthernet 0/8/0' },
              { ifName: 'GigabitEthernet 0/a/0' },
            ],
          },
        }),
      },
    });
    expect(out).toEqual([
      { ifName: 'GigabitEthernet 0/8/0', ipv4: '11.1.1.11/24', ipv6: '240e::1/64' },
      { ifName: 'GigabitEthernet 0/a/0', ipv4: '10.16.163.179/29', ipv6: '240e::a/64' },
    ]);
  });

  it('does not let stale _towerHubInventory override an explicit CE role', () => {
    const out = resolveVrWanEndpoints({
      role: 'CE',
      vr3_info: { interfaces: baseIfaces },
      vr_tower_vrctl: {
        config_json: JSON.stringify({
          _towerHubInventory: {
            wan: [
              { ifName: 'GigabitEthernet 0/8/0' },
              { ifName: 'GigabitEthernet 0/a/0' },
            ],
          },
          ce: { publicConfig: { wanName: 'GigabitEthernet 0/7/0' } },
        }),
      },
    });
    expect(out).toEqual([
      { ifName: 'GigabitEthernet 0/7/0', ipv4: '12.1.1.1/24', ipv6: '-' },
    ]);
  });

  it('returns dashes when configured WAN has no live L3 telemetry', () => {
    const out = resolveVrWanEndpoints({
      role: 'SPOKE_PE',
      vr3_info: { interfaces: [{ name: 'GigabitEthernet 0/7/0' }] },
      vr_tower_vrctl: {
        config_json: JSON.stringify({
          pe: { publicConfig: { wanName: 'GigabitEthernet 0/7/0' } },
        }),
      },
    });
    expect(out).toEqual([{ ifName: 'GigabitEthernet 0/7/0', ipv4: '-', ipv6: '-' }]);
  });
});
