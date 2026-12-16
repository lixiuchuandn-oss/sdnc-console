import {
  collectExpectedNeighbors,
  collectExpectedSidRoutes,
  evaluateSrv6HealthVerdict,
  findLiveNeighbor,
  isBgpSessionUp,
  isSidRouteExpectation,
  normalizeNeighborIp,
  resolvePublicBgpIndex,
  sidRoutePresentInLive,
} from './srv6.health';

describe('srv6.health helpers', () => {
  test('normalizeNeighborIp lowercases, strips brackets, and canonicalizes IPv6 per RFC 5952', () => {
    expect(normalizeNeighborIp(' 2001:DB8::1 ')).toBe('2001:db8::1');
    expect(normalizeNeighborIp('[2001:db8::1]')).toBe('2001:db8::1');
    expect(normalizeNeighborIp('2300:0:0:0:1::100')).toBe('2300::1:0:0:100');
    expect(normalizeNeighborIp('2400:0:0:0:1::100')).toBe('2400::1:0:0:100');
    expect(normalizeNeighborIp('2001:0db8:0000:0000::1')).toBe('2001:db8::1');
    expect(normalizeNeighborIp('2001:db8:0:1:1:1:1:1')).toBe('2001:db8:0:1:1:1:1:1');
    expect(normalizeNeighborIp('2001:db8:0:0:1:0:0:1')).toBe('2001:db8::1:0:0:1');
    expect(normalizeNeighborIp('240f:0000:0:0::/64')).toBe('240f::/64');
    expect(normalizeNeighborIp('[2300:0:0:0:1::100]')).toBe('2300::1:0:0:100');
    expect(normalizeNeighborIp('10.0.0.1')).toBe('10.0.0.1');
  });

  test('isBgpSessionUp accepts Established and numeric pfx column', () => {
    expect(isBgpSessionUp('Established')).toBe(true);
    expect(isBgpSessionUp('12')).toBe(true);
    expect(isBgpSessionUp('Active')).toBe(false);
    expect(isBgpSessionUp('2 4 N/A')).toBe(false);
  });

  test('resolvePublicBgpIndex prefers publicConfig / VRF0 block', () => {
    expect(
      resolvePublicBgpIndex({
        pe: { publicConfig: { publicBgpIndex: 2 } },
        bgp: [{ vrf: 1 }, { vrf: 2 }, { vrf: 0 }],
      }),
    ).toBe(2);
    expect(
      resolvePublicBgpIndex({
        bgp: [{ vrf: 7 }, { asn: 100 }],
      }),
    ).toBe(1);
  });

  test('collectExpectedNeighbors splits PE public vs private and CE private', () => {
    const { public: pub, private: priv } = collectExpectedNeighbors({
      tunnel: {
        peA: 'pe-a',
        peB: 'pe-b',
        ceA: 'ce-a',
        ceB: 'ce-b',
        injectedDelta: {
          peA: {
            neighbors: [
              { bgpIndex: 0, remote_ip: '2001:db8::b' },
              { bgpIndex: 1, remote_ip: '101.1.1.1' },
            ],
          },
          peB: {
            neighbors: [{ bgpIndex: 0, remote_ip: '2001:db8::a' }],
          },
          ceA: {
            neighbors: [{ bgpIndex: 0, remote_ip: '10.0.0.1' }],
          },
          ceB: {
            neighbors: [{ bgpIndex: 0, remote_ip: '10.0.0.2' }],
          },
        },
      },
      publicBgpIndexBySlot: { peA: 0, peB: 0 },
    });
    expect(pub.map((x) => x.remoteIp).sort()).toEqual(['2001:db8::a', '2001:db8::b']);
    expect(priv.map((x) => `${x.slot}:${x.remoteIp}`).sort()).toEqual([
      'ceA:10.0.0.1',
      'ceB:10.0.0.2',
      'peA:101.1.1.1',
    ]);
  });

  test('findLiveNeighbor matches by normalized IP and handles non-canonical IPv6 & multi-AFI', () => {
    const row = findLiveNeighbor(
      [
        { neighbor: '2001:DB8::1', as: '100', state: 'Established' },
        { neighbor: '10.0.0.1', as: '200', state: 'Active' },
      ],
      '2001:db8::1',
    );
    expect(row?.state).toBe('Established');

    const canonicalMatch = findLiveNeighbor(
      [
        { neighbor: '2300::1:0:0:100', as: '302', state: 'Active' },
        { neighbor: '2300::1:0:0:100', as: '302', state: 'Established' },
      ],
      '2300:0:0:0:1::100',
    );
    expect(canonicalMatch?.state).toBe('Established');
    expect(canonicalMatch?.neighbor).toBe('2300::1:0:0:100');
  });

  test('isSidRouteExpectation skips VRF default ::/0', () => {
    expect(isSidRouteExpectation({ destination: '240f:2033::/64', via: '203::33' })).toBe(true);
    expect(isSidRouteExpectation({ destination: '::/0', via: 'nexthop-vrf 0' })).toBe(false);
  });

  test('collectExpectedSidRoutes only takes PE SID routes', () => {
    const routes = collectExpectedSidRoutes({
      tunnel: {
        peA: 'pe-a',
        peB: 'pe-b',
        injectedDelta: {
          peA: {
            ipv6Routes: [
              { destination: '240f:20b::/64', via: '2001:db8::b' },
              { destination: '::/0', vrf: 7, via: 'nexthop-vrf 0' },
            ],
          },
          peB: {
            ipv6Routes: [{ destination: '240f:20a::/64', via: '2001:db8::a' }],
          },
        },
      },
    });
    expect(routes.map((r) => r.destination).sort()).toEqual(['240f:20a::/64', '240f:20b::/64']);
  });

  test('sidRoutePresentInLive matches prefix or raw blob', () => {
    expect(
      sidRoutePresentInLive(
        [{ raw: 'S  240f:2033::/64 via 203::33', protocol: 'S', prefix: '240f:2033::/64', next_hop: '203::33', interface: '' }],
        '',
        '240f:2033::/64',
        '203::33',
      ),
    ).toBe(true);
    expect(
      sidRoutePresentInLive([], 'S  240f:2044::/64 [1/0] via 203::44, eth0', '240f:2044::/64', '203::44'),
    ).toBe(true);
    expect(
      sidRoutePresentInLive(
        [{ raw: 'S  2400::/64 via 2400::1:0:0:100', protocol: 'S', prefix: '2400::/64', next_hop: '2400::1:0:0:100', interface: '' }],
        '',
        '2400:0:0:0::/64',
        '2400:0:0:0:1::100',
      ),
    ).toBe(true);
    expect(
      sidRoutePresentInLive([], 'S  2400::/64 [1/0] via 2400::1:0:0:100, eth0', '2400:0:0:0::/64', '2400:0:0:0:1::100'),
    ).toBe(true);
    expect(sidRoutePresentInLive([], '', '240f:2099::/64', '203::99')).toBe(false);
  });

  test('evaluateSrv6HealthVerdict distinguishes healthy, skipped, degraded, critical and unknown', () => {
    expect(evaluateSrv6HealthVerdict([]).verdict).toBe('unknown');
    expect(
      evaluateSrv6HealthVerdict([
        { key: 'bgp', status: 'pass', message: 'ok' },
        { key: 'privateBgp', status: 'pass', message: 'ok' },
        { key: 'dataplane', status: 'pass', message: 'ok' },
        { key: 'ceReach', status: 'pass', message: 'ok' },
      ]).verdict,
    ).toBe('healthy');
    const withSkip = evaluateSrv6HealthVerdict([
      { key: 'bgp', status: 'pass', message: 'ok' },
      { key: 'ceReach', status: 'skip', message: 'skipped' },
    ]);
    expect(withSkip.verdict).toBe('healthy');
    expect(withSkip.summary).toContain('跳过');
    expect(
      evaluateSrv6HealthVerdict([
        { key: 'bgp', status: 'pass', message: 'ok' },
        { key: 'privateBgp', status: 'warn', message: 'partial' },
      ]).verdict,
    ).toBe('degraded');
    expect(
      evaluateSrv6HealthVerdict([
        { key: 'bgp', status: 'warn', message: 'warn' },
        { key: 'ceReach', status: 'fail', message: 'timeout' },
      ]),
    ).toEqual({ verdict: 'critical', summary: 'timeout' });
  });
});
