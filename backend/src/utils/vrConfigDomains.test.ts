import {
  freezeSrv6BaselineJson,
  omitNonSrv6IfaceFields,
  overlayDomainSlice,
  preserveDeviceForeignIfaceFieldsOnSrv6Overlay,
  stitchForeignDomains,
  stripForeignDomains,
} from './vrConfigDomains';

describe('vrConfigDomains', () => {
  it('stripForeignDomains strips top-level and interface foreign fields without mutating input', () => {
    const input = {
      bgp: [{ asn: 65001 }],
      vrrp: [{ group_id: 1, vrrp_instance: [1] }],
      acl: [{ acl_id: 100 }],
      nat: [{ name: 'nat-1' }],
      nat_address_group: [{ group_id: 1, range: ['10.0.0.0/24'], static_mapping: [] }],
      ipsec: [{ ID: 'vpn-1' }],
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/7/0',
          ipv4_static: '11.1.1.11/24',
          ipv6_nd_proxy: '240e::301',
          vrrp: [{ vrid: 1, priority: 200 }],
          acl: [{ acl_id: 100, direction: 'in' }],
          nat: { enabled: true },
          nat_outbound: [{ acl_id: 200 }],
          nat_server: [{ inside: '10.0.0.2' }],
        },
      ],
    };

    const stripped = stripForeignDomains(input, 'srv6') as Record<string, unknown>;
    expect(stripped.vrrp).toBeUndefined();
    expect(stripped.acl).toBeUndefined();
    expect(stripped.nat).toBeUndefined();
    expect(stripped.nat_address_group).toBeUndefined();
    expect(stripped.ipsec).toBeUndefined();

    const row = (stripped.interfaces_GigabitEthernet as Record<string, unknown>[])[0];
    expect(row.ipv4_static).toBe('11.1.1.11/24');
    expect(row.ipv6_nd_proxy).toBe('240e::301');
    expect(row.vrrp).toBeUndefined();
    expect(row.acl).toBeUndefined();
    expect(row.nat).toBeUndefined();
    expect(row.nat_outbound).toBeUndefined();
    expect(row.nat_server).toBeUndefined();

    // 原输入保持不可变
    expect(input.nat_address_group).toHaveLength(1);
    expect(input.interfaces_GigabitEthernet[0].acl).toHaveLength(1);

    // compare-only 模式额外剥离 ipv6_nd_proxy
    const compareStripped = stripForeignDomains(input, 'srv6', {
      includeCompareOnlyIfaceFields: true,
    }) as Record<string, unknown>;
    expect((compareStripped.interfaces_GigabitEthernet as Record<string, unknown>[])[0].ipv6_nd_proxy).toBeUndefined();
  });

  it('stitchForeignDomains restores all foreign top-level and interface fields across name variants', () => {
    const formula = {
      bgp: [{ asn: 65001, neighbor: [{ remote_ip: '2200::100' }] }],
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/8/0',
          ipv4_static: '12.1.1.2/24',
          // 即使旧 formula 带了脏字段，也应以 source 为准覆盖/丢弃
          acl: [{ acl_id: 999, direction: 'out' }],
          vrrp: [{ vrid: 9 }],
        },
      ],
      nat_address_group: [{ group_id: 9 }],
    };
    const source = {
      bgp: [{ asn: 999 }],
      vrrp: [{ group_id: 1, vrrp_instance: [1] }],
      nat_address_group: [{ group_id: 2, range: ['20.0.0.0/24'] }],
      acl: [{ acl_id: 100 }],
      ipsec: [{ ID: 't1' }],
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet0/8/0',
          ipv4_static: '12.1.1.2/24',
          vrrp: [{ vrid: 1, priority: 200 }],
          acl: [{ acl_id: 100, direction: 'in' }],
        },
      ],
    };

    const ledger = stitchForeignDomains(formula, source, 'srv6');
    expect(ledger.bgp).toEqual(formula.bgp);
    expect(ledger.vrrp).toEqual(source.vrrp);
    expect(ledger.nat_address_group).toEqual(source.nat_address_group);
    expect(ledger.acl).toEqual(source.acl);
    expect(ledger.ipsec).toEqual(source.ipsec);
    const iface = (ledger.interfaces_GigabitEthernet as Record<string, unknown>[])[0];
    expect(iface.vrrp).toEqual([{ vrid: 1, priority: 200 }]);
    expect(iface.acl).toEqual([{ acl_id: 100, direction: 'in' }]);

    // source 无某字段时不凭空生成
    const cleanLedger = stitchForeignDomains(formula, { bgp: [{ asn: 1 }] }, 'srv6');
    expect(cleanLedger.nat_address_group).toBeUndefined();
    expect((cleanLedger.interfaces_GigabitEthernet as Record<string, unknown>[])[0].acl).toBeUndefined();
  });

  it('preserveDeviceForeignIfaceFieldsOnSrv6Overlay keeps device acl/nat/vrrp and drops stale formula values', () => {
    const device = {
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/7/0',
          ipv6_static: '2100::100/64',
          ipv6_nd_proxy: '2100::1:0:0:100',
          acl: [{ acl_id: 10, direction: 'in' }],
          nat_outbound: [{ acl_id: 20 }],
        },
        {
          name: 'GigabitEthernet 0/8/0',
          ipv4_static: '12.1.1.2/24',
        },
      ],
    };
    const merged: Record<string, unknown> = {
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet0/7/0',
          ipv6_static: '2100::100/64',
        },
        {
          name: 'GigabitEthernet 0/8/0',
          ipv4_static: '12.1.1.2/24',
          acl: [{ acl_id: 99, direction: 'out' }],
          vrrp: [{ vrid: 9 }],
        },
      ],
    };

    preserveDeviceForeignIfaceFieldsOnSrv6Overlay(device, merged);
    const rows = merged.interfaces_GigabitEthernet as Record<string, unknown>[];
    expect(rows[0].acl).toEqual([{ acl_id: 10, direction: 'in' }]);
    expect(rows[0].nat_outbound).toEqual([{ acl_id: 20 }]);
    expect(rows[0].ipv6_nd_proxy).toBe('2100::1:0:0:100');
    expect(rows[1].acl).toBeUndefined();
    expect(rows[1].vrrp).toBeUndefined();
  });

  it('overlayDomainSlice writes only current domain slice and never backfills stale device foreign slices', () => {
    const existingDb = {
      bgp: [{ asn: 65001 }],
      nat_address_group: [],
      acl: [{ acl_id: 1 }],
      _towerHubInventory: { wan: [{ id: 'w1', ifName: 'ge0' }], lan: [] },
    };
    const srv6Merged = {
      bgp: [{ asn: 65001, neighbor: [{ remote_ip: '2200::100' }] }],
      // 设备侧残留的旧 nat_address_group 与 ipsec 不得倒灌回 DB
      nat_address_group: [{ group_id: 9, static_mapping: [] }],
      ipsec: [{ ID: 'stale-vpn' }],
    };

    const nextDb = overlayDomainSlice(existingDb, srv6Merged, 'srv6');
    expect(nextDb.bgp).toEqual(srv6Merged.bgp);
    expect(nextDb.nat_address_group).toBeUndefined();
    expect(nextDb.acl).toEqual([{ acl_id: 1 }]);
    expect(nextDb.ipsec).toBeUndefined();
    expect(nextDb._towerHubInventory).toEqual(existingDb._towerHubInventory);

    // 若库里明确保留一条其它 NAT 组，也不会被设备侧旧值覆盖
    const existingWithNat = { ...existingDb, nat_address_group: [{ group_id: 2 }] };
    const nextWithNat = overlayDomainSlice(existingWithNat, srv6Merged, 'srv6');
    expect(nextWithNat.nat_address_group).toEqual([{ group_id: 2 }]);

    // nat 域回写仅更新 nat_address_group，不动 bgp/acl
    const afterNat = overlayDomainSlice(existingDb, { nat_address_group: [{ group_id: 5 }], bgp: [] }, 'nat');
    expect(afterNat.nat_address_group).toEqual([{ group_id: 5 }]);
    expect(afterNat.bgp).toEqual(existingDb.bgp);
    expect(afterNat.acl).toEqual(existingDb.acl);
  });

  it('freezeSrv6BaselineJson strips all foreign domains while keeping ipv6_nd_proxy', () => {
    const frozen = JSON.parse(
      freezeSrv6BaselineJson(
        JSON.stringify({
          bgp: [{ asn: 1 }],
          vrrp: [{ group_id: 1 }],
          acl: [{ acl_id: 10 }],
          nat: [{ name: 'n1' }],
          nat_address_group: [{ group_id: 1 }],
          ipsec: [{ ID: 'vpn' }],
          interfaces_GigabitEthernet: [
            {
              name: 'GigabitEthernet 0/7/0',
              ipv6_static: '2100::100/64',
              ipv6_nd_proxy: '2100::1:0:0:100',
              acl: [{ acl_id: 10, direction: 'in' }],
              nat: { enabled: true },
              vrrp: [{ vrid: 1 }],
            },
          ],
        }),
      ),
    );
    expect(frozen.vrrp).toBeUndefined();
    expect(frozen.acl).toBeUndefined();
    expect(frozen.nat).toBeUndefined();
    expect(frozen.nat_address_group).toBeUndefined();
    expect(frozen.ipsec).toBeUndefined();
    expect(frozen.interfaces_GigabitEthernet[0].ipv6_nd_proxy).toBe('2100::1:0:0:100');
    expect(frozen.interfaces_GigabitEthernet[0].acl).toBeUndefined();
    expect(frozen.interfaces_GigabitEthernet[0].nat).toBeUndefined();
    expect(frozen.interfaces_GigabitEthernet[0].vrrp).toBeUndefined();
  });

  it('omitNonSrv6IfaceFields strips foreign iface fields and ipv6_nd_proxy', () => {
    const out = omitNonSrv6IfaceFields([
      {
        name: 'ge0',
        ipv4_static: '1.1.1.1/24',
        ipv6_nd_proxy: '2100::1:0:0:100',
        acl: [{ acl_id: 1, direction: 'in' }],
        nat_outbound: [{ acl_id: 2 }],
        vrrp: [{ vrid: 1 }],
      },
    ]) as Record<string, unknown>[];
    expect(out[0]).toEqual({ name: 'ge0', ipv4_static: '1.1.1.1/24' });
  });
});
