import {
  checkInnerIfVrfOverlap,
  detectContributionConflicts,
  isIdempotentHubIpv6Route,
  pickPrimaryConflicts,
} from './srv6.conflict';
import type { Srv6EndpointInjectedDelta } from '../../entities/vRouter/srv6Tunnel.types';
import type { Srv6AliveContribution } from './srv6.recompute';
import { mergeBaselineWithContributions } from './srv6.merge';

const ref = (name: string, contrib: Srv6EndpointInjectedDelta): Srv6AliveContribution => ({
  tunnelId: `t-${name}`,
  tunnelName: name,
  slot: 'peA',
  contribution: contrib,
  createdAt: new Date(),
});

describe('srv6.conflict', () => {
  const baseline = {
    bgp: [{ vrf: 0, asn: 429, neighbor: [{ remote_ip: '203::99', remote_as: 99 }] }],
  };

  it('X1: C-N1 duplicate neighbor on same bgpIndex', () => {
    const existing = ref('T1', {
      neighbors: [{ bgpIndex: 0, remote_ip: '203::33', remote_as: 430 }],
    });
    const newContrib: Srv6EndpointInjectedDelta = {
      neighbors: [{ bgpIndex: 0, remote_ip: '203::33', remote_as: 431 }],
    };
    const conflicts = detectContributionConflicts(newContrib, [existing], {});
    expect(conflicts.some((c) => c.code === 'C-N1')).toBe(true);
  });

  it('X2: C-R1 same bgpIndex RD/RT segment', () => {
    const existing = ref('T1', {
      rdRt: [{ bgpIndex: 1, route_distinguisher: '429:1', route_target: '429:1' }],
    });
    const newContrib: Srv6EndpointInjectedDelta = {
      rdRt: [{ bgpIndex: 1, route_distinguisher: '429:2', route_target: '429:2' }],
    };
    const conflicts = detectContributionConflicts(newContrib, [existing], {});
    expect(conflicts.some((c) => c.code === 'C-R1')).toBe(true);
  });

  it('X3: different vrf inner segments pass neighbor check', () => {
    const existing = ref('T1', {
      neighbors: [{ bgpIndex: 1, remote_ip: '10.1.1.1', remote_as: 101 }],
    });
    const newContrib: Srv6EndpointInjectedDelta = {
      neighbors: [{ bgpIndex: 2, remote_ip: '10.2.2.2', remote_as: 102 }],
      rdRt: [{ bgpIndex: 2, route_distinguisher: '429:8888', route_target: '429:8888' }],
    };
    const conflicts = detectContributionConflicts(newContrib, [existing], baseline);
    expect(conflicts.filter((c) => c.code.startsWith('C-N') || c.code.startsWith('C-R'))).toHaveLength(0);
  });

  it('C-N2: neighbor already in baseline', () => {
    const conflicts = detectContributionConflicts(
      { neighbors: [{ bgpIndex: 0, remote_ip: '203::99', remote_as: 100 }] },
      [],
      baseline,
    );
    expect(conflicts.some((c) => c.code === 'C-N2')).toBe(true);
  });

  it('C-I1: same innerIf and vrf on hub PE', () => {
    const conflicts = checkInnerIfVrfOverlap(
      { innerIf: 'GigabitEthernet 0/0/1', innerVrf: 9999 },
      { innerIf: 'GigabitEthernet 0/0/1', innerVrf: 9999 },
      { tunnelId: 't1', tunnelName: 'T1' },
    );
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].code).toBe('C-I1');
  });

  it('M4: hub merge two spoke contributions coexist', () => {
    const hubBaseline = {
      bgp: [
        { vrf: 0, asn: 429, address_family: [] },
        { vrf: 9999, asn: 105, address_family: [{ address_family: 'ipv4', modifiler: 'unicast' }] },
        { vrf: 8888, asn: 106, address_family: [{ address_family: 'ipv4', modifiler: 'unicast' }] },
      ],
    };
    const c1: Srv6EndpointInjectedDelta = {
      neighbors: [
        { bgpIndex: 0, remote_ip: '203::33', remote_as: 430 },
        { bgpIndex: 1, remote_ip: '10.1.1.1', remote_as: 101 },
      ],
      rdRt: [{ bgpIndex: 1, route_distinguisher: '429:9999', route_target: '429:9999' }],
      ipv6Routes: [{ destination: '240f:2033::/64', via: '203::33' }],
    };
    const c2: Srv6EndpointInjectedDelta = {
      neighbors: [
        { bgpIndex: 0, remote_ip: '203::44', remote_as: 440 },
        { bgpIndex: 2, remote_ip: '10.2.2.2', remote_as: 102 },
      ],
      rdRt: [{ bgpIndex: 2, route_distinguisher: '429:8888', route_target: '429:8888' }],
      ipv6Routes: [{ destination: '240f:2044::/64', via: '203::44' }],
    };
    const merged = mergeBaselineWithContributions(hubBaseline, [c1, c2]);
    const pub = (merged.bgp as Record<string, unknown>[])[0];
    expect(pub.neighbor).toHaveLength(2);
    expect(merged.ipv6_route).toHaveLength(2);
  });

  it('Hub REUSE_VRF: private bgpIndex neighbor overlap is allowed', () => {
    const existing = ref('T1', {
      neighbors: [{ bgpIndex: 1, remote_ip: '10.1.1.1', remote_as: 101 }],
      rdRt: [{ bgpIndex: 1, route_distinguisher: '429:9999', route_target: '429:9999' }],
    });
    const newContrib: Srv6EndpointInjectedDelta = {
      neighbors: [{ bgpIndex: 1, remote_ip: '10.1.1.1', remote_as: 102 }],
      rdRt: [{ bgpIndex: 1, route_distinguisher: '429:9999', route_target: '429:9999' }],
    };
    const conflicts = detectContributionConflicts(newContrib, [existing], baseline, {
      hubPeSlot: true,
      hubVrfMode: 'REUSE_VRF',
    });
    expect(conflicts.some((c) => c.code === 'C-N1')).toBe(false);
    expect(conflicts.some((c) => c.code === 'C-R1')).toBe(false);
  });

  it('Hub PE slot: public bgpIndex 0 neighbor overlap still triggers C-N1', () => {
    const existing = ref('T1', {
      neighbors: [{ bgpIndex: 0, remote_ip: '203::33', remote_as: 430 }],
    });
    const newContrib: Srv6EndpointInjectedDelta = {
      neighbors: [{ bgpIndex: 0, remote_ip: '203::33', remote_as: 431 }],
    };
    const conflicts = detectContributionConflicts(newContrib, [existing], baseline, {
      hubPeSlot: true,
      hubVrfMode: 'REUSE_VRF',
    });
    expect(conflicts.some((c) => c.code === 'C-N1')).toBe(true);
  });

  it('Hub REUSE_VRF: skips C-I1 innerIf/vrf overlap', () => {
    const conflicts = detectContributionConflicts(
      { neighbors: [{ bgpIndex: 0, remote_ip: '203::55', remote_as: 430 }] },
      [],
      baseline,
      {
        hubPeSlot: true,
        hubVrfMode: 'REUSE_VRF',
        innerIfMeta: { innerIf: 'GigabitEthernet 0/0/1', innerVrf: 9999 },
        existingInnerIfMetas: [
          {
            tunnelId: 't1',
            tunnelName: 'T1',
            innerIf: 'GigabitEthernet 0/0/1',
            innerVrf: 9999,
          },
        ],
      },
    );
    expect(conflicts.some((c) => c.code === 'C-I1')).toBe(false);
  });

  it('Hub REUSE_VRF: allows idempotent ::/0 ipv6 route overlap on hub PE', () => {
    const route = { destination: '::/0', vrf: 9999, via: 'nexthop-vrf 0' };
    expect(isIdempotentHubIpv6Route(route)).toBe(true);
    const existing = ref('T1', { ipv6Routes: [route] });
    const newContrib: Srv6EndpointInjectedDelta = { ipv6Routes: [route] };
    const conflicts = detectContributionConflicts(newContrib, [existing], baseline, {
      hubPeSlot: true,
      hubVrfMode: 'REUSE_VRF',
    });
    expect(conflicts.some((c) => c.code === 'C-V1')).toBe(false);
  });

  it('Hub REUSE_VRF: shared hub CE slot skips pairwise conflicts', () => {
    const existing = ref('T1', {
      neighbors: [{ bgpIndex: 0, remote_ip: '10.88.1.1', remote_as: 201 }],
    });
    const newContrib: Srv6EndpointInjectedDelta = {
      neighbors: [{ bgpIndex: 0, remote_ip: '10.88.1.1', remote_as: 201 }],
    };
    const conflicts = detectContributionConflicts(newContrib, [existing], baseline, {
      sharedCeReuse: true,
    });
    expect(conflicts).toHaveLength(0);
  });

  it('Hub REUSE_VRF: allows duplicate RD/RT values on same bgpIndex', () => {
    const existing = ref('T1', {
      rdRt: [{ bgpIndex: 1, route_distinguisher: '429:9999', route_target: '429:9999' }],
    });
    const newContrib: Srv6EndpointInjectedDelta = {
      rdRt: [{ bgpIndex: 1, route_distinguisher: '429:9999', route_target: '429:9999' }],
    };
    const conflicts = detectContributionConflicts(newContrib, [existing], baseline, {
      hubPeSlot: true,
      hubVrfMode: 'REUSE_VRF',
    });
    expect(conflicts.some((c) => c.code === 'C-R1' || c.code === 'C-R2')).toBe(false);
  });

  it('Hub DEDICATED_VRF: blocks duplicate public neighbor on hub PE', () => {
    const existing = ref('T1', {
      neighbors: [{ bgpIndex: 0, remote_ip: '203::33', remote_as: 430 }],
    });
    const newContrib: Srv6EndpointInjectedDelta = {
      neighbors: [{ bgpIndex: 0, remote_ip: '203::33', remote_as: 431 }],
    };
    const conflicts = detectContributionConflicts(newContrib, [existing], baseline, {
      hubPeSlot: true,
      hubVrfMode: 'DEDICATED_VRF',
    });
    expect(conflicts.some((c) => c.code === 'C-N1')).toBe(true);
  });

  it('Hub DEDICATED_VRF: blocks same innerIf+vrf as another spoke', () => {
    const conflicts = detectContributionConflicts(
      { neighbors: [{ bgpIndex: 0, remote_ip: '203::55', remote_as: 430 }] },
      [],
      baseline,
      {
        hubPeSlot: true,
        hubVrfMode: 'DEDICATED_VRF',
        innerIfMeta: { innerIf: 'GigabitEthernet 0/0/1', innerVrf: 8888 },
        existingInnerIfMetas: [
          {
            tunnelId: 't1',
            tunnelName: 'T1',
            innerIf: 'GigabitEthernet 0/0/1',
            innerVrf: 8888,
          },
        ],
      },
    );
    expect(conflicts.some((c) => c.code === 'C-I1')).toBe(true);
  });

  it('Hub DEDICATED_VRF: different spoke SID routes do not conflict', () => {
    const existing = ref('T1', {
      ipv6Routes: [{ destination: '240f:2033::/64', via: '203::33' }],
    });
    const newContrib: Srv6EndpointInjectedDelta = {
      ipv6Routes: [{ destination: '240f:2044::/64', via: '203::44' }],
    };
    const conflicts = detectContributionConflicts(newContrib, [existing], baseline, {
      hubPeSlot: true,
      hubVrfMode: 'DEDICATED_VRF',
    });
    expect(conflicts.some((c) => c.code === 'C-V1')).toBe(false);
  });

  it('pickPrimaryConflicts prioritizes C-H1 blocking', () => {
    const conflicts = [
      { code: 'C-N1' as const, message: 'neighbor dup' },
      { code: 'C-H1' as const, message: 'blocking dup', tunnelId: 't1', tunnelName: 'T1' },
    ];
    const primary = pickPrimaryConflicts(conflicts, { hubTunnel: true, hubVrfMode: 'REUSE_VRF' });
    expect(primary).toHaveLength(1);
    expect(primary[0].code).toBe('C-H1');
  });

  it('pickPrimaryConflicts REUSE hub ignores secondary contribution conflicts (H6)', () => {
    const conflicts = [
      { code: 'C-V1' as const, message: '::/0 dup' },
      { code: 'C-N1' as const, message: 'ce dup' },
    ];
    const primary = pickPrimaryConflicts(conflicts, { hubTunnel: true, hubVrfMode: 'REUSE_VRF' });
    expect(primary).toHaveLength(0);
  });

  it('pickPrimaryConflicts DEDICATED hub keeps blocking contribution conflicts', () => {
    const conflicts = [
      { code: 'C-A1' as const, message: 'activate dup' },
      { code: 'C-N1' as const, message: 'neighbor dup' },
    ];
    const primary = pickPrimaryConflicts(conflicts, {
      hubTunnel: true,
      hubVrfMode: 'DEDICATED_VRF',
    });
    expect(primary).toHaveLength(1);
    expect(primary[0].code).toBe('C-N1');
  });

  it('C-R2 distinguishes RT overlap from RD overlap without misleading RD value', () => {
    const existing = ref('test1-1205', {
      rdRt: [{ bgpIndex: 1, route_distinguisher: '200:2', route_target: '200:200' }],
    });
    const newContrib: Srv6EndpointInjectedDelta = {
      rdRt: [{ bgpIndex: 2, route_distinguisher: '200:400', route_target: '200:200' }],
    };
    const conflicts = detectContributionConflicts(newContrib, [existing], baseline, {
      hubPeSlot: true,
      hubVrfMode: 'DEDICATED_VRF',
    });
    const cr2 = conflicts.filter((c) => c.code === 'C-R2');
    expect(cr2).toHaveLength(1);
    expect(cr2[0].message).toContain('路由目标（RT）200:200');
    expect(cr2[0].message).not.toContain('200:400');
  });

  it('C-R2 reports RD overlap and both collisions independently', () => {
    const existing = ref('T1', {
      rdRt: [{ bgpIndex: 1, route_distinguisher: '200:2', route_target: '200:200' }],
    });
    const rdOnly = detectContributionConflicts(
      { rdRt: [{ bgpIndex: 2, route_distinguisher: '200:2', route_target: '200:300' }] },
      [existing],
      baseline,
    ).filter((c) => c.code === 'C-R2');
    expect(rdOnly).toHaveLength(1);
    expect(rdOnly[0].message).toContain('路由标识（RD）200:2');

    const both = detectContributionConflicts(
      { rdRt: [{ bgpIndex: 2, route_distinguisher: '200:2', route_target: '200:200' }] },
      [existing],
      baseline,
    ).filter((c) => c.code === 'C-R2');
    expect(both).toHaveLength(2);
    expect(both.some((c) => c.message.includes('路由标识（RD）200:2'))).toBe(true);
    expect(both.some((c) => c.message.includes('路由目标（RT）200:200'))).toBe(true);
  });

  it('C-V1 detects global IPv6 overlap even with stray dev, and ignores different fe80 devs', () => {
    const existingGlobal = ref('T1', {
      ipv6Routes: [{ destination: '240f:2033::/64', via: '203::33' }],
    });
    const dupGlobalWithStrayDev: Srv6EndpointInjectedDelta = {
      ipv6Routes: [{ destination: '240f:2033::/64', via: '203::33', dev: 'GigabitEthernet 0/3/0' }],
    };
    expect(
      detectContributionConflicts(dupGlobalWithStrayDev, [existingGlobal], baseline).some(
        (c) => c.code === 'C-V1',
      ),
    ).toBe(true);

    const existingFe80 = ref('T2', {
      ipv6Routes: [{ destination: '240f:2033::/64', via: 'fe80::1', dev: 'GigabitEthernet 0/3/0' }],
    });
    const diffDevFe80: Srv6EndpointInjectedDelta = {
      ipv6Routes: [{ destination: '240f:2033::/64', via: 'fe80::1', dev: 'GigabitEthernet 0/4/0' }],
    };
    expect(
      detectContributionConflicts(diffDevFe80, [existingFe80], baseline).some(
        (c) => c.code === 'C-V1',
      ),
    ).toBe(false);
  });
});
