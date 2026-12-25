import {
  buildTunnelArchive,
  extractInnerBgpAsn,
  inferTunnelTopologyFromRoles,
  resolveHubPeSlotForWizard,
  resolveHubPeSlotFromRoles,
} from './srv6Archive';

describe('srv6Archive topology helpers', () => {
  it('infers S and H from PE roles', () => {
    expect(inferTunnelTopologyFromRoles('SPOKE_PE', 'SPOKE_PE')).toBe('S');
    expect(inferTunnelTopologyFromRoles('HUB_PE', 'SPOKE_PE')).toBe('H');
    expect(resolveHubPeSlotFromRoles('HUB_PE', 'SPOKE_PE')).toBe('peA');
    expect(resolveHubPeSlotFromRoles('SPOKE_PE', 'HUB_PE')).toBe('peB');
  });

  it('resolveHubPeSlotForWizard allows Hub-first on spoke_hub', () => {
    expect(resolveHubPeSlotForWizard(undefined, 'HUB_PE', 'spoke_hub')).toBe('peB');
    expect(resolveHubPeSlotForWizard('HUB_PE', undefined, 'spoke_hub')).toBe('peA');
    expect(resolveHubPeSlotForWizard('SPOKE_PE', 'HUB_PE', 'spoke_hub')).toBe('peB');
    expect(resolveHubPeSlotForWizard('HUB_PE', 'SPOKE_PE', 'spoke_hub')).toBe('peA');
    // 非 spoke_hub：单边 Hub 不展开
    expect(resolveHubPeSlotForWizard(undefined, 'HUB_PE', 'spoke_spoke')).toBeNull();
    expect(resolveHubPeSlotForWizard(undefined, 'HUB_PE', null)).toBeNull();
  });
});

describe('srv6Archive buildTunnelArchive', () => {
  const peerIp = '2408:2222::2';
  const ceWanIp = '10.20.30.40';

  /** 原始 PE：内网在 bgp[0]，公网在 bgp[1]；pe 元数据错误地标 publicBgpIndex=0 */
  const rawPeA = {
    pe: { publicConfig: { publicBgpIndex: 0 } },
    bgp: [
      { vrf: 10, asn: 65001 },
      { vrf: 0, asn: 65000, neighbor: [], address_family: [] },
    ],
    interfaces_GigabitEthernet: [
      { name: 'GigabitEthernet 0/0/0', ipv6_static: '2408:1111::1/64' },
      { name: 'GigabitEthernet 0/0/1', ipv4_static: '10.0.0.1/24', vrf: 10 },
    ],
  };

  const rawPeB = {
    bgp: [{ vrf: 0, asn: 65003 }],
    interfaces_GigabitEthernet: [{ name: 'GigabitEthernet 0/0/0', ipv6_static: `${peerIp}/64` }],
  };

  const rawCeA = {
    ce: { publicConfig: { wanName: 'GigabitEthernet 0/0/0' } },
    bgp: [{ asn: 65100 }, { asn: 65101 }],
    interfaces_GigabitEthernet: [{ name: 'GigabitEthernet 0/0/0', ipv4_static: `${ceWanIp}/24` }],
  };

  const injectedPeA = {
    ...rawPeA,
    pe: { publicConfig: { publicBgpIndex: 1 } },
    bgp: [
      rawPeA.bgp[0],
      {
        vrf: 0,
        asn: 65000,
        neighbor: [{ remote_ip: peerIp, remote_as: 65003 }],
        neighbor_disable_connected_check: [peerIp],
        address_family: [
          {
            address_family: 'ipv4',
            modifiler: 'vpn',
            activate_address_family: [peerIp],
          },
        ],
      },
    ],
  };

  it('uses injected storage cfg for public bgpIndex (not stale pe metadata)', () => {
    const archive = buildTunnelArchive({
      peAInnerIf: 'GigabitEthernet 0/0/1',
      peBInnerIf: 'GigabitEthernet 0/0/0',
      peConfigs: { peA: rawPeA, peB: rawPeB },
      ceConfigs: { ceA: rawCeA, ceB: rawCeA },
      peStorageCfgs: { peA: injectedPeA, peB: rawPeB },
      cePreviewCfgs: { ceA: rawCeA, ceB: rawCeA },
      rdRtMeta: { rtCommon: '200:100', rdMap: { peA: '200:101', peB: '200:102' } },
    });

    const peerNeighbor = archive.injectedDelta?.peA?.neighbors?.find((n) => n.remote_ip === peerIp);
    expect(peerNeighbor?.bgpIndex).toBe(1);
    expect(peerNeighbor?.ebgp_multihop).toBe(255);
    expect(archive.injectedDelta?.peA?.activateAddressFamily?.[0]?.bgpIndex).toBe(1);
    expect(archive.injectedDelta?.peA?.neighborDisableConnectedCheck?.[0]?.bgpIndex).toBe(1);
    const ceNeighbor = archive.injectedDelta?.ceA?.neighbors?.find((n) => n.remote_ip);
    expect(ceNeighbor?.ebgp_multihop).toBeUndefined();
    expect(ceNeighbor?.remote_as).toBe(65001);
    expect(archive.endpointFingerprint?.peA?.innerBgpAsn).toBe(65001);
  });

  it('without peStorageCfgs falls back to raw cfg public index (legacy)', () => {
    const archive = buildTunnelArchive({
      peAInnerIf: 'GigabitEthernet 0/0/1',
      peBInnerIf: 'GigabitEthernet 0/0/0',
      peConfigs: { peA: rawPeA, peB: rawPeB },
      ceConfigs: { ceA: rawCeA, ceB: rawCeA },
      rdRtMeta: { rtCommon: '200:100', rdMap: { peA: '200:101', peB: '200:102' } },
    });
    const peerNeighbor = archive.injectedDelta?.peA?.neighbors?.find((n) => n.remote_ip === peerIp);
    // raw cfg 上 findIndex 公网段为 1；不再误用 stale metadata 的 0
    expect(peerNeighbor?.bgpIndex).toBe(1);
  });

  it('builds Hub–Spoke archive with hubBindings and hub fingerprint', () => {
    const hubPe = {
      bgp: [{ vrf: 0, asn: 65000 }],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/0/0', ipv6_static: '2408:hub::1/64' },
        { name: 'GigabitEthernet 0/0/1', ipv4_static: '10.0.0.1/24', vrf: 10 },
      ],
      segment_routing_srv6: { prefix: '2001:db8:hub' },
    };
    const spokePe = {
      bgp: [{ vrf: 0, asn: 65003 }],
      interfaces_GigabitEthernet: [{ name: 'GigabitEthernet 0/0/0', ipv6_static: `${peerIp}/64` }],
      segment_routing_srv6: { prefix: '2001:db8:spoke' },
    };
    const archive = buildTunnelArchive({
      peA: 'hub-uuid',
      peB: 'spoke-uuid',
      peAInnerIf: 'GigabitEthernet 0/0/1',
      peBInnerIf: 'GigabitEthernet 0/0/0',
      peConfigs: { peA: hubPe, peB: spokePe },
      ceConfigs: { ceA: rawCeA, ceB: rawCeA },
      rdRtMeta: { rtCommon: '200:100', rdMap: { peA: '200:101', peB: '200:102' } },
      tunnelTopology: 'H',
      hubPeSlot: 'peA',
      hubVrfMode: 'REUSE_VRF',
      hubWanIf: 'GigabitEthernet 0/0/0',
    });
    expect(archive.tunnelTopology).toBe('H');
    expect(archive.hubBindings?.peerPublicNeighbor).toBe(peerIp);
    expect(archive.hubBindings?.hubPeUuid).toBe('hub-uuid');
    expect(archive.endpointFingerprint?.peA?.wanIf).toBe('GigabitEthernet 0/0/0');
    expect(archive.endpointFingerprint?.peA?.peerPublicNeighbor).toBe(peerIp);
    const hubNeighbor = archive.injectedDelta?.peA?.neighbors?.find((n) => n.remote_ip === peerIp);
    expect(hubNeighbor?.bgpIndex).toBe(0);
    expect(hubNeighbor?.ebgp_multihop).toBe(255);
  });

  it('uses hub inventory wan ipv6 when hub cfg lacks wan interface', () => {
    const hubPe = {
      bgp: [{ vrf: 0, asn: 65000 }, { vrf: 10, asn: 65001 }],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/0/1', ipv4_static: '10.0.0.1/24', vrf: 10 },
      ],
      segment_routing_srv6: { prefix: '2001:db8:hub' },
    };
    const spokePe = {
      bgp: [{ vrf: 0, asn: 65003 }],
      interfaces_GigabitEthernet: [{ name: 'GigabitEthernet 0/0/0', ipv6_static: `${peerIp}/64` }],
      segment_routing_srv6: { prefix: '2001:db8:spoke' },
    };
    const archive = buildTunnelArchive({
      peA: 'hub-uuid',
      peB: 'spoke-uuid',
      peAInnerIf: 'GigabitEthernet 0/0/1',
      peBInnerIf: 'GigabitEthernet 0/0/0',
      peConfigs: { peA: hubPe, peB: spokePe },
      ceConfigs: { ceA: rawCeA, ceB: rawCeA },
      rdRtMeta: { rtCommon: '200:100', rdMap: { peA: '200:101', peB: '200:102' } },
      tunnelTopology: 'H',
      hubPeSlot: 'peA',
      hubVrfMode: 'REUSE_VRF',
      hubWanIf: 'GigabitEthernet 0/0/9',
      hubWanInventoryId: 'w-inv',
      hubInventory: {
        wan: [
          {
            id: 'w-inv',
            ifName: 'GigabitEthernet 0/0/9',
            ipv6: '2408:hub:wan::1/64',
          },
        ],
        lan: [],
      },
    });
    const spokeNeighbor = archive.injectedDelta?.peB?.neighbors?.find((n) => n.remote_ip === '2408:hub:wan::1');
    expect(spokeNeighbor).toBeDefined();
    const hubSidRoute = archive.injectedDelta?.peA?.ipv6Routes?.find((r) => r.destination.includes('/64'));
    // Hub 无 ipv6_route 网关时 SID/64 回退对端 Spoke 公网 IPv6，不用 inventory 口地址作 via
    expect(hubSidRoute?.via).toBe(peerIp);
  });

  it('rejects SID/64 when via falls inside destination CIDR', () => {
    const peA = {
      bgp: [{ vrf: 0, asn: 65000 }, { vrf: 10, asn: 65001 }],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/0/0', ipv6_static: '2100::1/64' },
        { name: 'GigabitEthernet 0/0/1', ipv4_static: '10.0.0.1/24', vrf: 10 },
      ],
      segment_routing_srv6: { prefix: '2100::aaaa' },
    };
    const peB = {
      bgp: [{ vrf: 0, asn: 65003 }],
      interfaces_GigabitEthernet: [{ name: 'GigabitEthernet 0/0/0', ipv6_static: '2200::100/64' }],
      segment_routing_srv6: { prefix: '2200::1235' },
    };
    expect(() =>
      buildTunnelArchive({
        peA: 'pe-a',
        peB: 'pe-b',
        peAInnerIf: 'GigabitEthernet 0/0/1',
        peBInnerIf: 'GigabitEthernet 0/0/0',
        peConfigs: { peA, peB },
        ceConfigs: { ceA: rawCeA, ceB: rawCeA },
        rdRtMeta: { rtCommon: '200:100', rdMap: { peA: '200:101', peB: '200:102' } },
        tunnelTopology: 'S',
      }),
    ).toThrow(/缺少网关信息/);
  });

  it('omits SID static when locator shares WAN prefix (on-link)', () => {
    const peA = {
      bgp: [{ vrf: 0, asn: 65000 }, { vrf: 10, asn: 65001 }],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/0/0', ipv6_static: '2200::1/64' },
        { name: 'GigabitEthernet 0/0/1', ipv4_static: '10.0.0.1/24', vrf: 10 },
      ],
      segment_routing_srv6: { prefix: '2200::aaaa' },
    };
    const peB = {
      bgp: [{ vrf: 0, asn: 65003 }],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/0/0', ipv6_static: '2200::100/64' },
        { name: 'GigabitEthernet 0/0/1', ipv4_static: '10.0.0.2/24', vrf: 10 },
      ],
      segment_routing_srv6: { prefix: '2200::1235' },
    };
    const archive = buildTunnelArchive({
      peA: 'pe-a',
      peB: 'pe-b',
      peAInnerIf: 'GigabitEthernet 0/0/1',
      peBInnerIf: 'GigabitEthernet 0/0/1',
      peConfigs: { peA, peB },
      ceConfigs: { ceA: rawCeA, ceB: rawCeA },
      rdRtMeta: { rtCommon: '200:100', rdMap: { peA: '200:101', peB: '200:102' } },
      tunnelTopology: 'S',
    });
    const peASid = archive.injectedDelta?.peA?.ipv6Routes?.filter((r) => r.destination !== '::/0');
    const peBSid = archive.injectedDelta?.peB?.ipv6Routes?.filter((r) => r.destination !== '::/0');
    expect(peASid).toEqual([]);
    expect(peBSid).toEqual([]);
    expect(archive.injectedDelta?.peA?.ipv6Routes?.some((r) => r.destination === '::/0')).toBe(true);
    expect(archive.injectedDelta?.peB?.ipv6Routes?.some((r) => r.destination === '::/0')).toBe(true);
  });

  it('Hub SID/64 via prefers WAN ipv6_route gateway over interface address', () => {
    const hubPe = {
      bgp: [{ vrf: 0, asn: 65000 }, { vrf: 10, asn: 65001 }],
      ipv6_route: [{ destination: '290f:2033:3333::/64', via: '203::33' }],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 2/2/0', ipv6_static: '203::22/64' },
        { name: 'GigabitEthernet 2/3/0', ipv4_static: '10.0.0.1/24', vrf: 10 },
      ],
      segment_routing_srv6: { prefix: '240f:2033::1235' },
    };
    const spokePe = {
      bgp: [{ vrf: 0, asn: 65003 }],
      interfaces_GigabitEthernet: [{ name: 'GigabitEthernet 0/0/0', ipv6_static: `${peerIp}/64` }],
      segment_routing_srv6: { prefix: '2001:db8:spoke' },
    };
    const archive = buildTunnelArchive({
      peA: 'hub-uuid',
      peB: 'spoke-uuid',
      peAInnerIf: 'GigabitEthernet 2/3/0',
      peBInnerIf: 'GigabitEthernet 0/0/0',
      peConfigs: { peA: hubPe, peB: spokePe },
      ceConfigs: { ceA: rawCeA, ceB: rawCeA },
      rdRtMeta: { rtCommon: '200:100', rdMap: { peA: '200:101', peB: '200:102' } },
      tunnelTopology: 'H',
      hubPeSlot: 'peA',
      hubVrfMode: 'REUSE_VRF',
      hubWanIf: 'GigabitEthernet 2/2/0',
      hubWanInventoryId: 'w-inv',
      hubInventory: {
        wan: [
          {
            id: 'w-inv',
            ifName: 'GigabitEthernet 2/2/0',
            ipv6: '203::22/64',
          },
        ],
        lan: [],
      },
    });
    const hubSidRoute = archive.injectedDelta?.peA?.ipv6Routes?.find((r) => r.destination.includes('/64'));
    expect(hubSidRoute?.via).toBe('203::33');
    expect(hubSidRoute?.via).not.toBe('203::22');
  });

  it('carries dev on SID/64 route when PE WAN IPv6 gateway is fe80 link-local', () => {
    const peA = {
      bgp: [{ vrf: 0, asn: 65000 }, { vrf: 10, asn: 65001 }],
      ipv6_route: [
        {
          destination: '::/0',
          via: 'fe80::f816:3eff:fe1a:a71e',
          dev: 'GigabitEthernet 0/3/0',
        },
      ],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/3/0', ipv6_static: '203::22/64' },
        { name: 'GigabitEthernet 0/4/0', ipv4_static: '10.0.0.1/24', vrf: 10 },
      ],
      segment_routing_srv6: { prefix: '240f:2022::1' },
    };
    const peB = {
      bgp: [{ vrf: 0, asn: 65003 }],
      interfaces_GigabitEthernet: [{ name: 'GigabitEthernet 0/0/0', ipv6_static: `${peerIp}/64` }],
      segment_routing_srv6: { prefix: '240f:2033::1235' },
    };
    const archive = buildTunnelArchive({
      peA: 'pe-a',
      peB: 'pe-b',
      peAInnerIf: 'GigabitEthernet 0/4/0',
      peBInnerIf: 'GigabitEthernet 0/0/0',
      peConfigs: { peA, peB },
      ceConfigs: { ceA: rawCeA, ceB: rawCeA },
      rdRtMeta: { rtCommon: '200:100', rdMap: { peA: '200:101', peB: '200:102' } },
      tunnelTopology: 'S',
    });
    const sidRoute = archive.injectedDelta?.peA?.ipv6Routes?.find((r) => r.destination.includes('/64'));
    expect(sidRoute).toEqual({
      destination: '240f:2033::/64',
      via: 'fe80::f816:3eff:fe1a:a71e',
      dev: 'GigabitEthernet 0/3/0',
    });
  });

  it('writes HA CE fingerprint even without CE device config', () => {
    const archive = buildTunnelArchive({
      peA: 'pe-a',
      peB: 'pe-b',
      peAInnerIf: 'GigabitEthernet 0/0/1',
      peBInnerIf: 'GigabitEthernet 0/0/0',
      peConfigs: { peA: rawPeA, peB: rawPeB },
      ceConfigs: {},
      rdRtMeta: { rtCommon: '200:100', rdMap: { peA: '200:101', peB: '200:102' } },
      ceAHaBinding: {
        haGroupId: 'ha-1',
        haGroupName: 'ha-1',
        memberRole: 'primary',
        memberVrUuid: 'ce1',
        peerVrUuid: 'ce2',
        primaryVrUuid: 'ce1',
        backupVrUuid: 'ce2',
      },
      ceBHaBinding: {
        haGroupId: 'ha-2',
        haGroupName: 'ha-2',
        memberRole: 'backup',
        memberVrUuid: 'ce4',
        peerVrUuid: 'ce3',
        primaryVrUuid: 'ce3',
        backupVrUuid: 'ce3',
      },
    });
    expect(archive.endpointFingerprint?.ceA).toMatchObject({
      haGroupId: 'ha-1',
      haGroupName: 'ha-1',
      backupVrUuid: 'ce2',
    });
    expect(archive.endpointFingerprint?.ceB).toMatchObject({
      haGroupId: 'ha-2',
      haGroupName: 'ha-2',
      backupVrUuid: 'ce3',
    });
  });

  it('CE remote-as uses selected LAN VRF BGP ASN not bgp[1]', () => {
    const peA = {
      bgp: [
        { vrf: 0, asn: 65002 },
        { vrf: 10001, asn: 65002 },
        { vrf: 10002, asn: 65008 },
      ],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/a/0', ipv6_static: '2600::100/64' },
        { name: 'GigabitEthernet 0/b/0', ipv4_static: '26.1.1.2/24', vrf: 10002 },
      ],
      segment_routing_srv6: { prefix: '2200::aaaa' },
    };
    const peB = {
      bgp: [{ vrf: 0, asn: 65555 }],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/0/0', ipv6_static: `${peerIp}/64` },
        { name: 'GigabitEthernet 0/0/1', ipv4_static: '55.1.1.1/24', vrf: 4001 },
      ],
      segment_routing_srv6: { prefix: '2500::aaaa' },
    };
    const archive = buildTunnelArchive({
      peAInnerIf: 'GigabitEthernet 0/b/0',
      peBInnerIf: 'GigabitEthernet 0/0/1',
      peConfigs: { peA, peB },
      ceConfigs: { ceA: rawCeA, ceB: rawCeA },
      rdRtMeta: { rtCommon: '200:100', rdMap: { peA: '200:101', peB: '200:102' } },
      tunnelTopology: 'S',
    });
    const ceNeighbor = archive.injectedDelta?.ceA?.neighbors?.find((n) => n.remote_ip === '26.1.1.2');
    expect(ceNeighbor?.remote_as).toBe(65008);
    expect(archive.endpointFingerprint?.peA?.innerBgpAsn).toBe(65008);
  });

  it('Hub CE remote-as prefers inventory privateAsn over stale device VRF BGP', () => {
    const hubPe = {
      bgp: [
        { vrf: 0, asn: 65002 },
        { vrf: 10002, asn: 65006 },
      ],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/a/0', ipv6_static: '2600::100/64' },
        { name: 'GigabitEthernet 0/b/0', ipv4_static: '26.1.1.2/24', vrf: 10002 },
      ],
      segment_routing_srv6: { prefix: '2200::aaaa' },
    };
    const spokePe = {
      bgp: [{ vrf: 0, asn: 65555 }],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/0/0', ipv6_static: `${peerIp}/64` },
        { name: 'GigabitEthernet 0/0/1', ipv4_static: '55.1.1.1/24', vrf: 4001 },
      ],
      segment_routing_srv6: { prefix: '2500::aaaa' },
    };
    const archive = buildTunnelArchive({
      peA: 'hub-uuid',
      peB: 'spoke-uuid',
      peAInnerIf: 'GigabitEthernet 0/b/0',
      peBInnerIf: 'GigabitEthernet 0/0/1',
      peConfigs: { peA: hubPe, peB: spokePe },
      ceConfigs: { ceA: rawCeA, ceB: rawCeA },
      rdRtMeta: { rtCommon: '200:100', rdMap: { peA: '200:101', peB: '200:102' } },
      tunnelTopology: 'H',
      hubPeSlot: 'peA',
      hubVrfMode: 'DEDICATED_VRF',
      hubWanIf: 'GigabitEthernet 0/a/0',
      hubInventory: {
        wan: [{ id: 'w1', ifName: 'GigabitEthernet 0/a/0', ipv6: '2600::100/64' }],
        lan: [
          {
            id: 'l1',
            ifName: 'GigabitEthernet 0/b/0',
            vrf: 10002,
            privateAsn: 65008,
            routerId: '26.1.1.2',
          },
        ],
      },
    });
    const ceNeighbor = archive.injectedDelta?.ceA?.neighbors?.find((n) => n.remote_ip === '26.1.1.2');
    expect(ceNeighbor?.remote_as).toBe(65008);
    expect(archive.endpointFingerprint?.peA?.innerBgpAsn).toBe(65008);
  });
});

describe('extractInnerBgpAsn', () => {
  it('reads dedicated VRF ASN when public BGP is at index 0', () => {
    const cfg = {
      bgp: [
        { vrf: 0, asn: 65002 },
        { vrf: 10001, asn: 65002 },
        { vrf: 10002, asn: 65008 },
      ],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/b/0', ipv4_static: '26.1.1.2/24', vrf: 10002 },
      ],
    };
    expect(extractInnerBgpAsn(cfg, 'GigabitEthernet 0/b/0')).toBe(65008);
  });

  it('prefers hub inventory privateAsn over stale device VRF BGP asn', () => {
    const cfg = {
      bgp: [
        { vrf: 0, asn: 65002 },
        { vrf: 10002, asn: 65006 },
      ],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/b/0', ipv4_static: '26.1.1.2/24', vrf: 10002 },
      ],
    };
    expect(
      extractInnerBgpAsn(cfg, 'GigabitEthernet 0/b/0', {
        hubInventory: {
          lan: [{ ifName: 'GigabitEthernet 0/b/0', privateAsn: 65008 }],
        },
      }),
    ).toBe(65008);
  });

  it('falls back to hub inventory privateAsn when VRF BGP is missing', () => {
    const cfg = {
      bgp: [{ vrf: 0, asn: 65002 }],
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/b/0', ipv4_static: '26.1.1.2/24', vrf: 10002 },
      ],
    };
    expect(
      extractInnerBgpAsn(cfg, 'GigabitEthernet 0/b/0', {
        hubInventory: {
          lan: [{ ifName: 'GigabitEthernet 0/b/0', privateAsn: 65008 }],
        },
      }),
    ).toBe(65008);
  });
});
