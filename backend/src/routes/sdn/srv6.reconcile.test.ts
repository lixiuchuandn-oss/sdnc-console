import { jsonEqual, srv6LedgerEqual } from './srv6.reconcile';
import { mergeBaselineWithContributions } from './srv6.merge';
import { stitchForeignDomains } from '../../utils/vrConfigDomains';

describe('srv6.reconcile', () => {
  it('jsonEqual compares business semantics (meta, key order, neighbor order ignored)', () => {
    expect(jsonEqual({ a: 1, b: [2] }, { a: 1, b: [2] })).toBe(true);
    expect(jsonEqual({ b: [2], a: 1 }, { a: 1, b: [2] })).toBe(true);
    expect(
      jsonEqual({ a: 1, _id: { $oid: 'x' }, updateDate: 1 }, { a: 1, _id: { $oid: 'y' } }),
    ).toBe(true);
    expect(
      jsonEqual(
        { bgp: [{ asn: 1, neighbor: [{ remote_ip: 'a' }, { remote_ip: 'b' }] }] },
        { bgp: [{ asn: 1, neighbor: [{ remote_ip: 'b' }, { remote_ip: 'a' }] }] },
      ),
    ).toBe(true);
    expect(jsonEqual({ a: 1 }, { a: 2 })).toBe(false);
  });

  it('zero-tunnel effective should equal baseline after merge', () => {
    const baseline = { bgp: [{ asn: 100 }], pe: { role: 'PE' } };
    const effective = mergeBaselineWithContributions(baseline, []);
    expect(jsonEqual(effective, baseline)).toBe(true);
  });

  it('invariant: stored config should match merge when contribs known', () => {
    const baseline = { bgp: [{ asn: 429, address_family: [] }] };
    const contrib = {
      neighbors: [{ bgpIndex: 0, remote_ip: '203::33', remote_as: 430 }],
    };
    const expected = mergeBaselineWithContributions(baseline, [contrib]);
    const drifted = { ...expected, extra: true };
    expect(jsonEqual(drifted, expected)).toBe(false);
  });

  it('Hub REUSE merge invariant matches recompute shape', () => {
    const baseline = {
      bgp: [
        { vrf: 0, asn: 430, address_family: [] },
        { vrf: 7777, asn: 106, address_family: [{ address_family: 'ipv4', modifiler: 'unicast' }] },
      ],
    };
    const c1 = {
      delta: {
        neighbors: [{ bgpIndex: 0, remote_ip: '203::22', remote_as: 430 }],
        rdRt: [{ bgpIndex: 1, route_distinguisher: '200:1', route_target: '200:100' }],
      },
      isHubPeSlot: true,
      hubVrfMode: 'REUSE_VRF' as const,
    };
    const c2 = {
      delta: {
        neighbors: [{ bgpIndex: 0, remote_ip: '203::44', remote_as: 440 }],
        rdRt: [{ bgpIndex: 1, route_distinguisher: '200:9', route_target: '200:200' }],
      },
      isHubPeSlot: true,
      hubVrfMode: 'REUSE_VRF' as const,
    };
    const expected = mergeBaselineWithContributions(baseline, [c1, c2]);
    expect(jsonEqual(expected, mergeBaselineWithContributions(baseline, [c1, c2]))).toBe(true);
    const af = ((expected.bgp as Record<string, unknown>[])[1].address_family as Record<
      string,
      unknown
    >[])[0];
    expect(af.route_target).toBe('200:100');
  });

  it('srv6LedgerEqual ignores HA vrrp on ledger vs baseline/formula', () => {
    const ledger = {
      bgp: [{ asn: 65001 }],
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/8/0',
          ipv4_static: '12.1.1.2/24',
          vrrp: [{ vrid: 1, priority: 100, preempt: true }],
        },
      ],
      vrrp: [{ group_id: 1, vrrp_instance: [1], track_gateway: ['12.1.1.2'] }],
    };
    const formula = {
      bgp: [{ asn: 65001 }],
      interfaces_GigabitEthernet: [{ name: 'GigabitEthernet 0/8/0', ipv4_static: '12.1.1.2/24' }],
    };
    expect(jsonEqual(ledger, formula)).toBe(false);
    expect(srv6LedgerEqual(ledger, formula)).toBe(true);
  });

  it('srv6LedgerEqual ignores nat_address_group/nat/acl/ipsec and interface acl/nat fields', () => {
    const ledger = {
      bgp: [{ asn: 65001 }],
      nat: [{ name: 'n1' }],
      nat_address_group: [{ group_id: 1, static_mapping: [] }],
      acl: [{ acl_id: 100 }],
      ipsec: [{ ID: 'vpn-1' }],
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/7/0',
          ipv6_static: '2100::100/64',
          acl: [{ acl_id: 100, direction: 'in' }],
          nat_outbound: [{ acl_id: 200 }],
        },
      ],
    };
    const formula = {
      bgp: [{ asn: 65001 }],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/7/0', ipv6_static: '2100::100/64' },
      ],
    };
    expect(srv6LedgerEqual(ledger, formula)).toBe(true);
  });

  it('mergeBaselineWithContributions strips legacy nat/acl/ipsec frozen in baseline and stitch preserves clean ledger', () => {
    const dirtyBaseline = {
      bgp: [{ asn: 65001, address_family: [] }],
      nat_address_group: [{ group_id: 9, range: ['10.0.0.0/24'], static_mapping: [] }],
      acl: [{ acl_id: 10 }],
      ipsec: [{ ID: 'old-vpn' }],
      interfaces_GigabitEthernet: [
        {
          name: 'GigabitEthernet 0/7/0',
          ipv6_static: '2100::100/64',
          acl: [{ acl_id: 10, direction: 'in' }],
          nat_server: [{ inside: '10.0.0.2' }],
        },
      ],
    };
    const expected = mergeBaselineWithContributions(dirtyBaseline, []);
    expect(expected.nat_address_group).toBeUndefined();
    expect(expected.acl).toBeUndefined();
    expect(expected.ipsec).toBeUndefined();
    expect((expected.interfaces_GigabitEthernet as Record<string, unknown>[])[0].acl).toBeUndefined();
    expect((expected.interfaces_GigabitEthernet as Record<string, unknown>[])[0].nat_server).toBeUndefined();

    // 账本里已删除 nat_address_group（仅保留 acl）时，回刷不会把旧基线的 nat_address_group 复活写回
    const currentLedger = {
      bgp: [{ asn: 65001, address_family: [] }],
      acl: [{ acl_id: 20 }],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/7/0', ipv6_static: '2100::100/64' },
      ],
    };
    const repairedLedger = stitchForeignDomains(expected, currentLedger, 'srv6');
    expect(repairedLedger.nat_address_group).toBeUndefined();
    expect(repairedLedger.ipsec).toBeUndefined();
    expect(repairedLedger.acl).toEqual([{ acl_id: 20 }]);
  });

  it('srv6LedgerEqual matches fe80 ipv6_route with same dev and flags different dev', () => {
    const base = {
      bgp: [{ asn: 65001 }],
      ipv6_route: [{ destination: '::/0', via: 'fe80::1', dev: 'GigabitEthernet 0/3/0' }],
    };
    const sameLedger = {
      bgp: [{ asn: 65001 }],
      ipv6_route: [{ destination: '::/0', via: 'fe80::1', dev: 'GigabitEthernet 0/3/0' }],
    };
    const diffDevLedger = {
      bgp: [{ asn: 65001 }],
      ipv6_route: [{ destination: '::/0', via: 'fe80::1', dev: 'GigabitEthernet 0/4/0' }],
    };
    expect(srv6LedgerEqual(sameLedger, base)).toBe(true);
    expect(srv6LedgerEqual(diffDevLedger, base)).toBe(false);
  });
});
