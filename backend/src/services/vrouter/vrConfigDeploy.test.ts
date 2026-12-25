import {
  detectDeployDrift,
  getBlockingDriftConflicts,
  mergeDeviceWithPlatformSlice,
  normalizeIpsecSliceForDevice,
  sanitizeConfig,
  stripMeta,
} from './vrConfigDeploy';

describe('vrConfigDeploy', () => {
  it('stripMeta removes CSM and tower extension fields', () => {
    const input = {
      bgp: [],
      code: 200,
      updateDate: 'x',
      _towerHubInventory: { wan: [] },
    };
    expect(stripMeta(input)).toEqual({ bgp: [] });
  });

  it('merge acl slice preserves device nat/ipsec', () => {
    const device = {
      nat: [{ name: 'n1' }],
      ipsec: [{ ID: 't1' }],
      acl: [{ acl_id: 1, rule: [] }],
      bgp: [{ asn: 100 }],
    };
    const platform = {
      acl: [{ acl_id: 2, rule: [{ rule_id: 1 }] }],
      nat: [],
    };
    const merged = mergeDeviceWithPlatformSlice(device, platform, 'acl');
    expect(merged.acl).toEqual(platform.acl);
    expect(merged.nat).toEqual(device.nat);
    expect(merged.ipsec).toEqual(device.ipsec);
    expect(merged.bgp).toEqual(device.bgp);
  });

  it('merge srv6 overlays platform keys but keeps device acl/nat/ipsec', () => {
    const device = {
      acl: [{ acl_id: 1 }],
      nat: [{ name: 'n1' }],
      ipsec: [{ ID: 'vpn' }],
      bgp: [{ asn: 1 }],
    };
    const platform = {
      bgp: [{ asn: 429 }],
      ipv4_route: [{ destination: '10.0.0.0/24' }],
      acl: [],
      nat: [],
      ipsec: [],
      _towerHubInventory: { wan: [] },
    };
    const merged = mergeDeviceWithPlatformSlice(device, platform, 'srv6');
    expect(merged.bgp).toEqual(platform.bgp);
    expect(merged.ipv4_route).toEqual(platform.ipv4_route);
    expect(merged.acl).toEqual(device.acl);
    expect(merged.nat).toEqual(device.nat);
    expect(merged.ipsec).toEqual(device.ipsec);
    expect(merged).not.toHaveProperty('_towerHubInventory');
  });

  it('merge srv6 clears device ipv6_route when platform omits the key (last-tunnel delete)', () => {
    const device = {
      bgp: [{ asn: 429, address_family: [] }],
      ipv6_route: [
        { destination: '2100::/64', via: '2100::100' },
        { destination: '::/0', vrf: 9999, via: 'nexthop-vrf 0' },
      ],
      acl: [{ acl_id: 1 }],
    };
    // 直连基线 recompute：无 ipv6_route key（历史路径）或显式 []
    const platformAbsent = { bgp: [{ asn: 429, address_family: [] }] };
    const mergedAbsent = mergeDeviceWithPlatformSlice(device, platformAbsent, 'srv6');
    expect(mergedAbsent.ipv6_route).toEqual([]);
    expect(mergedAbsent.acl).toEqual(device.acl);

    const platformEmpty = { bgp: [{ asn: 429, address_family: [] }], ipv6_route: [] };
    const mergedEmpty = mergeDeviceWithPlatformSlice(device, platformEmpty, 'srv6');
    expect(mergedEmpty.ipv6_route).toEqual([]);
  });

  it('detectDeployDrift flags leftover ipv6_route when platform omits the key', () => {
    const device = {
      bgp: [{ asn: 429, address_family: [] }],
      ipv6_route: [
        { destination: '2100::/64', via: '2100::100' },
        { destination: '::/0', vrf: 9999, via: 'nexthop-vrf 0' },
      ],
    };
    const platform = { bgp: [{ asn: 429, address_family: [] }] };
    const conflicts = detectDeployDrift(device, platform, 'srv6');
    const ipv6 = conflicts.filter((c) => c.key === 'ipv6_route');
    expect(ipv6).toHaveLength(1);
    expect(ipv6[0].kind).toBe('DOMAIN_OVERWRITE');
    expect(getBlockingDriftConflicts(conflicts).some((c) => c.key === 'ipv6_route')).toBe(true);
  });

  it('detectDeployDrift does not flag ipv6_route when device and platform both lack it', () => {
    const device = { bgp: [{ asn: 429, address_family: [] }] };
    const platform = { bgp: [{ asn: 429, address_family: [] }] };
    const conflicts = detectDeployDrift(device, platform, 'srv6');
    expect(conflicts.some((c) => c.key === 'ipv6_route')).toBe(false);
  });

  it('merge srv6 keeps baseline wan ipv6_route when platform still has them after delete', () => {
    const wanRoute = { destination: '::/0', via: '240e::1' };
    const device = {
      bgp: [{ asn: 429 }],
      ipv6_route: [wanRoute, { destination: '2100::/64', via: '2100::100' }],
    };
    const platform = {
      bgp: [{ asn: 429 }],
      ipv6_route: [wanRoute],
    };
    const merged = mergeDeviceWithPlatformSlice(device, platform, 'srv6');
    expect(merged.ipv6_route).toEqual([wanRoute]);
  });

  it('merge srv6 keeps device interface vrrp when platform interfaces omit it', () => {
    const deviceVrrp = [{ vrid: 1, priority: 200, virtual_ipaddress: ['11.1.1.100/24'] }];
    const device = {
      vrrp: [{ group_id: 1, vrrp_instance: [1], track_interval: 3, track_gateway: [] }],
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/7/0',
          ipv4_static: '11.1.1.11/24',
          vrrp: deviceVrrp,
        },
        { name: 'GigabitEthernet 0/8/0', ipv4_static: '12.1.1.1/24' },
      ],
      bgp: [{ asn: 65000, neighbor: [{ remote_ip: '11.1.1.1', remote_as: 65001 }] }],
    };
    const platform = {
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/7/0', ipv4_static: '11.1.1.11/24' },
        { name: 'GigabitEthernet 0/8/0', ipv4_static: '12.1.1.1/24' },
      ],
      bgp: [{ asn: 65000, neighbor: [] }],
    };
    const merged = mergeDeviceWithPlatformSlice(device, platform, 'srv6');
    expect(merged.vrrp).toEqual(device.vrrp);
    expect(merged.bgp).toEqual(platform.bgp);
    const wan = (merged.interfaces_GigabitEthernet as Array<Record<string, unknown>>)[0];
    expect(wan.vrrp).toEqual(deviceVrrp);
  });

  it('merge srv6 keeps device ipv6_nd_proxy when platform interfaces omit it', () => {
    const device = {
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/7/0',
          ipv6_static: '240e:398:8507:1:1::1/64',
          ipv6_nd_proxy: '240e:398:8507:1:1::301',
        },
      ],
      bgp: [{ asn: 65000 }],
    };
    const platform = {
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/7/0', ipv6_static: '240e:398:8507:1:1::1/64' },
      ],
      bgp: [{ asn: 65000 }],
    };
    const merged = mergeDeviceWithPlatformSlice(device, platform, 'srv6');
    const wan = (merged.interfaces_GigabitEthernet as Array<Record<string, unknown>>)[0];
    expect(wan.ipv6_nd_proxy).toBe('240e:398:8507:1:1::301');
  });

  it('merge srv6 prefers live device vrrp over stale formula vrrp', () => {
    const deviceVrrp = [
      {
        vrid: 1,
        priority: 200,
        advert_interval: 1,
        virtual_ipaddress: ['34.1.1.254/24'],
        unicast_peer: '34.1.1.4',
        unicast_source: '34.1.1.3',
      },
    ];
    const staleFormulaVrrp = [{ ...deviceVrrp[0], auth_pass: '654321', priority: 50 }];
    const device = {
      vrrp: [{ group_id: 1, vrrp_instance: [1] }],
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/8/0',
          ipv4_static: '34.1.1.3/24',
          vrrp: deviceVrrp,
        },
      ],
      bgp: [{ asn: 65000 }],
    };
    const platform = {
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/8/0',
          ipv4_static: '34.1.1.3/24',
          vrrp: staleFormulaVrrp,
        },
      ],
      bgp: [{ asn: 65000, neighbor: [] }],
      vrrp: [{ group_id: 9, vrrp_instance: [9] }],
    };
    const merged = mergeDeviceWithPlatformSlice(device, platform, 'srv6');
    const wan = (merged.interfaces_GigabitEthernet as Array<Record<string, unknown>>)[0];
    expect(wan.vrrp).toEqual(deviceVrrp);
    expect(merged.vrrp).toEqual(device.vrrp);
    expect(merged.bgp).toEqual(platform.bgp);
  });

  it('merge srv6 drops formula iface vrrp when device has none', () => {
    const device = {
      interfaces_GigabitEthernet: [{ name: 'GigabitEthernet 0/8/0', ipv4_static: '34.1.1.3/24' }],
      bgp: [{ asn: 65000 }],
    };
    const platform = {
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/8/0',
          ipv4_static: '34.1.1.3/24',
          vrrp: [{ vrid: 1, auth_pass: '654321' }],
        },
      ],
      bgp: [{ asn: 65000 }],
    };
    const merged = mergeDeviceWithPlatformSlice(device, platform, 'srv6');
    const wan = (merged.interfaces_GigabitEthernet as Array<Record<string, unknown>>)[0];
    expect(wan.vrrp).toBeUndefined();
  });

  it('merge srv6 preserves iface vrrp across whitespace name variants and interface key', () => {
    const deviceVrrp = [{ vrid: 1, priority: 200, virtual_ipaddress: ['11.1.1.100/24'] }];
    const device = {
      vrrp: [{ group_id: 1, vrrp_instance: [1] }],
      interface: [
        {
          name: 'GigabitEthernet 0/7/0',
          ipv4_static: '11.1.1.11/24',
          vrrp: deviceVrrp,
        },
      ],
    };
    const platform = {
      interface: [{ name: 'GigabitEthernet0/7/0', ipv4_static: '11.1.1.11/24' }],
      bgp: [{ asn: 65000 }],
    };
    const merged = mergeDeviceWithPlatformSlice(device, platform, 'srv6');
    const wan = (merged.interface as Array<Record<string, unknown>>)[0];
    expect(wan.vrrp).toEqual(deviceVrrp);
    expect(merged.vrrp).toEqual(device.vrrp);
  });

  it('normalizeIpsecSliceForDevice converts booleans and drops dpd', () => {
    const out = normalizeIpsecSliceForDevice([
      {
        ID: 'a',
        dpd: true,
        'nat-traversal': true,
        'sa-initiate': false,
      },
    ]) as Record<string, unknown>[];
    expect(out[0].dpd).toBeUndefined();
    expect(out[0]['nat-traversal']).toBe('true');
    expect(out[0]['sa-initiate']).toBe('false');
  });

  it('merge nat slice overlays nat_address_group from platform', () => {
    const device = {
      nat: [{ name: 'device-only' }],
      nat_address_group: [{ group_id: 9, static_mapping: [] }],
      acl: [{ acl_id: 1 }],
      bgp: [{ asn: 1 }],
    };
    const platform = {
      nat_address_group: [
        { group_id: 1, range: ['10.0.0.0/24'], static_mapping: [{ inside: '10.0.0.1' }] },
      ],
    };
    const merged = mergeDeviceWithPlatformSlice(device, platform, 'nat');
    expect(merged.nat_address_group).toEqual(platform.nat_address_group);
    expect(merged.nat).toEqual(device.nat);
    expect(merged.acl).toEqual(device.acl);
    expect(merged.bgp).toEqual(device.bgp);
  });

  it('detectDeployDrift flags device acl history when platform acl differs', () => {
    const device = { acl: [{ acl_id: 1, rule: [] }], bgp: [{ asn: 1 }] };
    const platform = { acl: [{ acl_id: 2, rule: [] }] };
    const conflicts = detectDeployDrift(device, platform, 'acl');
    expect(getBlockingDriftConflicts(conflicts)).toHaveLength(1);
    expect(conflicts[0].kind).toBe('DOMAIN_OVERWRITE');
    expect(conflicts[0].key).toBe('acl');
  });

  it('detectDeployDrift does not flag non-srv6 domains (acl/nat/ipsec/vrrp) when pushing srv6', () => {
    const device = {
      acl: [{ acl_id: 99 }],
      nat: [{ name: 'n1' }],
      nat_address_group: [{ group_id: 7, static_mapping: [] }],
      ipsec: [{ ID: 'vpn-old' }],
      bgp: [{ asn: 1 }],
    };
    const platform = {
      bgp: [{ asn: 429 }],
      acl: [],
      nat_address_group: [],
    };
    const conflicts = detectDeployDrift(device, platform, 'srv6');
    const blockers = getBlockingDriftConflicts(conflicts);
    expect(blockers.some((c) => c.key === 'bgp')).toBe(true);
    expect(conflicts.some((c) => c.key === 'acl')).toBe(false);
    expect(conflicts.some((c) => c.key === 'nat')).toBe(false);
    expect(conflicts.some((c) => c.key === 'nat_address_group')).toBe(false);
    expect(conflicts.some((c) => c.key === 'ipsec')).toBe(false);
  });

  it('merge srv6 preserves device interface acl/nat fields and ignores them in detectDeployDrift', () => {
    const device = {
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/7/0',
          ipv4_static: '11.1.1.11/24',
          acl: [{ acl_id: 2000, direction: 'in' }],
          nat_outbound: [{ acl_id: 2001 }],
        },
      ],
      bgp: [{ asn: 65001 }],
    };
    const platform = {
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/7/0',
          ipv4_static: '11.1.1.11/24',
          acl: [{ acl_id: 999, direction: 'out' }],
        },
      ],
      bgp: [{ asn: 65001 }],
    };
    expect(getBlockingDriftConflicts(detectDeployDrift(device, platform, 'srv6'))).toEqual([]);
    const merged = mergeDeviceWithPlatformSlice(device, platform, 'srv6');
    const row = (merged.interfaces_GigabitEthernet as Record<string, unknown>[])[0];
    expect(row.acl).toEqual([{ acl_id: 2000, direction: 'in' }]);
    expect(row.nat_outbound).toEqual([{ acl_id: 2001 }]);
  });

  it('detectDeployDrift skips srv6 when platform only injects extra neighbors/routes', () => {
    const device = {
      bgp: [{ asn: 65001, router_id: '10.1.1.100', address_family: [] }],
      ipv6_route: [{ destination: '2200::/64', via: '2100::1' }],
    };
    const platform = {
      bgp: [
        {
          asn: 65001,
          router_id: '10.1.1.100',
          address_family: [{ address_family: 'ipv4', modifiler: 'vpn' }],
          neighbor: [{ remote_ip: '2200::100', remote_as: 65002 }],
        },
      ],
      ipv6_route: [
        { destination: '2200::/64', via: '2100::1' },
        { destination: '::/0', vrf: 10001, via: 'nexthop-vrf 0' },
      ],
    };
    const conflicts = detectDeployDrift(device, platform, 'srv6');
    expect(getBlockingDriftConflicts(conflicts)).toHaveLength(0);
  });

  it('detectDeployDrift ignores device HA vrrp when comparing srv6 overlays', () => {
    const device = {
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/8/0',
          ipv4_static: '12.1.1.2/24',
          vrrp: [
            {
              vrid: 1,
              advert_interval: 1,
              virtual_ipaddress: ['12.1.1.254/24'],
              auth_pass: '123456',
              priority: 200,
              preempt: true,
            },
          ],
        },
      ],
      vrrp: [{ group_id: 1, vrrp_instance: [1], track_interval: 1 }],
      bgp: [{ asn: 65001 }],
    };
    const platform = {
      interfaces_GigabitEthernet: [{ name: 'GigabitEthernet 0/8/0', ipv4_static: '12.1.1.2/24' }],
      bgp: [{ asn: 65001 }],
    };
    const conflicts = detectDeployDrift(device, platform, 'srv6');
    expect(getBlockingDriftConflicts(conflicts)).toHaveLength(0);
    expect(conflicts.some((c) => c.key === 'vrrp')).toBe(false);
  });

  it('detectDeployDrift ignores device ipv6_nd_proxy when comparing srv6 overlays', () => {
    const device = {
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/7/0',
          ipv6_static: '240e:398:8507:1:1::1/64',
          ipv6_nd_proxy: '240e:398:8507:1:1::301',
        },
      ],
      bgp: [{ asn: 65001 }],
    };
    const platform = {
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/7/0', ipv6_static: '240e:398:8507:1:1::1/64' },
      ],
      bgp: [{ asn: 65001 }],
    };
    const conflicts = detectDeployDrift(device, platform, 'srv6');
    expect(getBlockingDriftConflicts(conflicts)).toHaveLength(0);
  });

  it('merge srv6 does not overlay platform empty vrrp onto device HA groups', () => {
    const device = {
      vrrp: [{ group_id: 1, vrrp_instance: [1] }],
      bgp: [{ asn: 1 }],
    };
    const platform = {
      vrrp: [],
      bgp: [{ asn: 429 }],
    };
    const merged = mergeDeviceWithPlatformSlice(device, platform, 'srv6');
    expect(merged.vrrp).toEqual(device.vrrp);
    expect(merged.bgp).toEqual(platform.bgp);
  });

  it('detectDeployDrift still blocks srv6 when interface addressing differs besides vrrp', () => {
    const device = {
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/8/0',
          ipv4_static: '12.1.1.2/24',
          vrrp: [{ vrid: 1, priority: 200 }],
        },
      ],
    };
    const platform = {
      interfaces_GigabitEthernet: [{ name: 'GigabitEthernet 0/8/0', ipv4_static: '12.1.1.9/24' }],
    };
    const conflicts = detectDeployDrift(device, platform, 'srv6');
    const iface = getBlockingDriftConflicts(conflicts).find((c) => c.key === 'interfaces_GigabitEthernet');
    expect(iface).toBeTruthy();
    expect(iface?.message).not.toMatch(/vrrp/);
  });

  it('detectDeployDrift still blocks srv6 when device has extra neighbor', () => {
    const device = {
      bgp: [
        {
          asn: 65001,
          neighbor: [{ remote_ip: '2001:db8::9', remote_as: 99 }],
        },
      ],
    };
    const platform = {
      bgp: [
        {
          asn: 65001,
          neighbor: [{ remote_ip: '2200::100', remote_as: 65002 }],
        },
      ],
    };
    const conflicts = detectDeployDrift(device, platform, 'srv6');
    const bgp = getBlockingDriftConflicts(conflicts).find((c) => c.key === 'bgp');
    expect(bgp).toBeTruthy();
    expect(bgp?.message).toMatch(/2001:db8::9|设备多出|将覆盖/);
  });

  it('applies driftPolicy symmetrically: nat/ipsec allow pure additions while blocking mutations; acl blocks additions too', () => {
    const natDevice = { nat_address_group: [{ group_id: 1, range: ['10.0.0.0/24'], static_mapping: [] }] };
    const natAddPlatform = {
      nat_address_group: [
        { group_id: 1, range: ['10.0.0.0/24'], static_mapping: [] },
        { group_id: 2, range: ['10.0.1.0/24'], static_mapping: [] },
      ],
    };
    expect(getBlockingDriftConflicts(detectDeployDrift(natDevice, natAddPlatform, 'nat'))).toEqual([]);

    const natRemovePlatform = { nat_address_group: [{ group_id: 2, range: ['10.0.1.0/24'], static_mapping: [] }] };
    expect(getBlockingDriftConflicts(detectDeployDrift(natDevice, natRemovePlatform, 'nat'))).toHaveLength(1);

    const ipsecDevice = { ipsec: [{ ID: 'vpn-1', ike_remote_ip: '1.1.1.1' }] };
    const ipsecAdd = {
      ipsec: [
        { ID: 'vpn-1', ike_remote_ip: '1.1.1.1' },
        { ID: 'vpn-2', ike_remote_ip: '2.2.2.2' },
      ],
    };
    expect(getBlockingDriftConflicts(detectDeployDrift(ipsecDevice, ipsecAdd, 'ipsec'))).toEqual([]);
    expect(
      getBlockingDriftConflicts(detectDeployDrift(ipsecDevice, { ipsec: [] }, 'ipsec')),
    ).toHaveLength(1);

    const aclDevice = { acl: [{ acl_id: 100, rule: [] }] };
    const aclAdd = { acl: [{ acl_id: 100, rule: [] }, { acl_id: 200, rule: [] }] };
    expect(getBlockingDriftConflicts(detectDeployDrift(aclDevice, aclAdd, 'acl'))).toHaveLength(1);
  });

  it('merges and checks drift for acl/nat interface bindings while leaving undeclared iface fields untouched', () => {
    const device = {
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/7/0',
          ipv4_static: '10.1.1.1/24',
          acl: [{ acl_id: 100, direction: 'in' }],
          nat_outbound: [{ acl_id: 200 }],
        },
      ],
    };
    // 仅传顶层 acl，未声明接口 acl：不误清设备接口 acl 也不报接口漂移
    const topOnlyPlatform = { acl: [{ acl_id: 100, rule: [] }] };
    expect(getBlockingDriftConflicts(detectDeployDrift(device, topOnlyPlatform, 'acl'))).toEqual([]);
    const topOnlyMerged = mergeDeviceWithPlatformSlice(device, topOnlyPlatform, 'acl');
    expect((topOnlyMerged.interfaces_GigabitEthernet as Record<string, unknown>[])[0].acl).toEqual([
      { acl_id: 100, direction: 'in' },
    ]);

    // 显式传接口解绑 acl: []：应拦截接口漂移且合并后删除接口 acl
    const unbindPlatform = {
      interfaces_GigabitEthernet: [{ name: 'GigabitEthernet0/7/0', acl: [] }],
    };
    const aclDrift = detectDeployDrift(device, unbindPlatform, 'acl');
    expect(aclDrift).toHaveLength(1);
    expect(aclDrift[0].key).toBe('interfaces_GigabitEthernet.acl');
    const unbindMerged = mergeDeviceWithPlatformSlice(device, unbindPlatform, 'acl');
    expect(
      (unbindMerged.interfaces_GigabitEthernet as Record<string, unknown>[])[0].acl,
    ).toBeUndefined();

    // NAT nat_outbound 纯追加放行，删改拦截
    const natAddPlatform = {
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/7/0',
          nat_outbound: [{ acl_id: 200 }, { acl_id: 201 }],
        },
      ],
    };
    expect(getBlockingDriftConflicts(detectDeployDrift(device, natAddPlatform, 'nat'))).toEqual([]);
    const natClearPlatform = {
      interfaces_GigabitEthernet: [{ name: 'GigabitEthernet 0/7/0', nat_outbound: [] }],
    };
    expect(
      getBlockingDriftConflicts(detectDeployDrift(device, natClearPlatform, 'nat')),
    ).toHaveLength(1);
  });

  it('sanitizeConfig preserves ipv6_route dev for fe80 link-local via and strips dev for global via', () => {
    const sanitized = sanitizeConfig({
      ipv6_route: [
        { destination: '::/0', via: 'fe80::f816:3eff:fe1a:a71e', dev: 'GigabitEthernet 0/3/0' },
        { destination: '::/0', via: '203::33', dev: 'GigabitEthernet 0/7/0' },
      ],
    });
    expect(sanitized.ipv6_route).toEqual([
      { destination: '::/0', via: 'fe80::f816:3eff:fe1a:a71e', dev: 'GigabitEthernet 0/3/0' },
      { destination: '::/0', via: '203::33' },
    ]);
  });

  it('detectDeployDrift distinguishes fe80 ipv6_route items by dev', () => {
    const device = {
      ipv6_route: [{ destination: '::/0', via: 'fe80::1', dev: 'GigabitEthernet 0/3/0' }],
    };
    const samePlatform = {
      ipv6_route: [{ destination: '::/0', via: 'fe80::1', dev: 'GigabitEthernet 0/3/0' }],
    };
    const diffDevPlatform = {
      ipv6_route: [{ destination: '::/0', via: 'fe80::1', dev: 'GigabitEthernet 0/4/0' }],
    };
    expect(detectDeployDrift(device, samePlatform, 'srv6')).toEqual([]);
    expect(detectDeployDrift(device, diffDevPlatform, 'srv6').some((c) => c.key === 'ipv6_route')).toBe(true);
  });

  it('detectDeployDrift sanitizes global stray/empty dev and trims fe80 dev before comparing', () => {
    const device = {
      ipv6_route: [
        { destination: '240f:2044::/64', via: '203::44' },
        { destination: '::/0', via: 'fe80::1', dev: 'GigabitEthernet 0/3/0' },
      ],
    };
    const platformStrayDev = {
      ipv6_route: [
        { destination: '240f:2044::/64', via: '203::44', dev: 'GigabitEthernet 0/7/0' },
        { destination: '::/0', via: 'fe80::1', dev: ' GigabitEthernet 0/3/0 ' },
      ],
    };
    const platformEmptyDev = {
      ipv6_route: [
        { destination: '240f:2044::/64', via: '203::44', dev: '' },
        { destination: '::/0', via: 'fe80::1', dev: 'GigabitEthernet 0/3/0' },
      ],
    };
    const platformDiffFe80Dev = {
      ipv6_route: [
        { destination: '240f:2044::/64', via: '203::44' },
        { destination: '::/0', via: 'fe80::1', dev: 'GigabitEthernet 0/4/0' },
      ],
    };
    expect(detectDeployDrift(device, platformStrayDev, 'srv6')).toEqual([]);
    expect(detectDeployDrift(device, platformEmptyDev, 'srv6')).toEqual([]);
    expect(
      getBlockingDriftConflicts(detectDeployDrift(device, platformDiffFe80Dev, 'srv6')).some(
        (c) => c.key === 'ipv6_route',
      ),
    ).toBe(true);
  });
});
