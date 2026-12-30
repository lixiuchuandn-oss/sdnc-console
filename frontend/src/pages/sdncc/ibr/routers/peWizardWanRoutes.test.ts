import {
  assertUniqueHubInventoryIfNames,
  assertUniquePeWizardIfNames,
  buildIpv6StaticRouteForWan,
  buildWanStaticRoutesFromRows,
  enrichHubWanRowsFromDeviceRoutes,
  isLinkLocalIpv6Host,
  mergeHubWanFormRowsForWizard,
  pickIpv4RouteForWan,
  sanitizeIpv6RoutesForDevice,
  type WanRouteFormRow,
} from './peWizardWanRoutes';

describe('peWizardWanRoutes P2', () => {
  it('buildWanStaticRoutesFromRows emits per-WAN ipv4 dev+priority and ipv6 routes', () => {
    const { ipv4_route, ipv6_route } = buildWanStaticRoutesFromRows([
      {
        ifName: 'GigabitEthernet 2/2/0',
        ipv4RouteDest: '0.0.0.0/0',
        ipv4RoutePriority: 100,
        ipv6Dest: '::/0',
        ipv6Via: '203::33',
      },
      {
        ifName: 'GigabitEthernet 2/3/0',
        ipv6Dest: '240f::/64',
        ipv6Via: '203::44',
      },
    ]);
    expect(ipv4_route).toHaveLength(1);
    expect(ipv4_route[0]).toEqual({
      destination: '0.0.0.0/0',
      dev: 'GigabitEthernet 2/2/0',
      priority: 100,
    });
    expect(ipv6_route).toHaveLength(2);
    expect(ipv6_route[0]).toEqual({ destination: '::/0', via: '203::33' });
    expect(ipv6_route[1]).toEqual({ destination: '240f::/64', via: '203::44' });
    expect((ipv6_route[0] as Record<string, unknown>).dev).toBeUndefined();
  });

  it('buildWanStaticRoutesFromRows emits ipv4 route with default priority when only dest is set', () => {
    const { ipv4_route } = buildWanStaticRoutesFromRows([
      { ifName: 'GigabitEthernet 0/7/0', ipv4RouteDest: '0.0.0.0/0' },
    ]);
    expect(ipv4_route).toEqual([
      { destination: '0.0.0.0/0', dev: 'GigabitEthernet 0/7/0', priority: 100 },
    ]);
  });

  it('sanitizeIpv6RoutesForDevice strips dev for global via and preserves dev for fe80 link-local', () => {
    const out = sanitizeIpv6RoutesForDevice({
      ipv6_route: [
        { destination: '::/0', via: '203::33', dev: 'ge0' },
        { destination: '::/0', via: 'fe80::f816:3eff:fe1a:a71e', dev: 'GigabitEthernet 0/3/0' },
      ],
    });
    expect(out.ipv6_route[0]).toEqual({ destination: '::/0', via: '203::33' });
    expect(out.ipv6_route[1]).toEqual({
      destination: '::/0',
      via: 'fe80::f816:3eff:fe1a:a71e',
      dev: 'GigabitEthernet 0/3/0',
    });
  });

  it('carries dev automatically when ipv6 via is fe80 link-local and keeps global unicast without dev', () => {
    expect(isLinkLocalIpv6Host('FE80::1')).toBe(true);
    expect(isLinkLocalIpv6Host('203::33')).toBe(false);
    expect(isLinkLocalIpv6Host('fe80::1/64')).toBe(false);

    expect(buildIpv6StaticRouteForWan('::/0', 'fe80::1', 'GigabitEthernet 0/3/0')).toEqual({
      destination: '::/0',
      via: 'fe80::1',
      dev: 'GigabitEthernet 0/3/0',
    });
    expect(buildIpv6StaticRouteForWan('::/0', '203::33', 'GigabitEthernet 0/3/0')).toEqual({
      destination: '::/0',
      via: '203::33',
    });

    const { ipv6_route } = buildWanStaticRoutesFromRows([
      { ifName: 'GigabitEthernet 0/3/0', ipv6Dest: '::/0', ipv6Via: 'fe80::1' },
      { ifName: 'GigabitEthernet 0/4/0', ipv6Dest: '::/0', ipv6Via: 'fe80::1' },
      { ifName: 'GigabitEthernet 0/5/0', ipv6Dest: '2408::/64', ipv6Via: '2408::1' },
    ]);
    expect(ipv6_route).toEqual([
      { destination: '::/0', via: 'fe80::1', dev: 'GigabitEthernet 0/3/0' },
      { destination: '::/0', via: 'fe80::1', dev: 'GigabitEthernet 0/4/0' },
      { destination: '2408::/64', via: '2408::1' },
    ]);
  });

  it('pickIpv4RouteForWan matches spaced/unspaced WAN names and dest without dev', () => {
    expect(
      pickIpv4RouteForWan(
        [{ destination: '20.2.2.100/32', dev: 'GigabitEthernet0/8/0', priority: 100 }],
        'GigabitEthernet 0/8/0',
        '20.2.2.100/32',
      )?.destination,
    ).toBe('20.2.2.100/32');
    expect(
      pickIpv4RouteForWan(
        [{ destination: '20.2.2.100/32', priority: 80 }],
        'GigabitEthernet 0/8/0',
        '20.2.2.100/32',
      )?.priority,
    ).toBe(80);
    expect(
      pickIpv4RouteForWan([{ destination: '20.2.2.100/32', priority: 100 }], 'GigabitEthernet 0/8/0', undefined, undefined, true)
        ?.destination,
    ).toBe('20.2.2.100/32');
  });

  it('enrichHubWanRowsFromDeviceRoutes maps routes by interface dev', () => {
    const rows = enrichHubWanRowsFromDeviceRoutes<WanRouteFormRow>(
      [{ ifName: 'ge0' }, { ifName: 'ge1' }],
      {
        ipv4_route: [{ destination: '0.0.0.0/0', dev: 'ge0', priority: 80 }],
        ipv6_route: [
          { destination: '::/0', via: '203::33' },
          { destination: '::/0', via: '203::44' },
        ],
      },
    );
    expect(rows[0].ipv4RouteDest).toBe('0.0.0.0/0');
    expect(rows[0].ipv4RoutePriority).toBe(80);
    expect(rows[0].ipv6Via).toBe('203::33');
    expect(rows[1].ipv6Via).toBe('203::44');
  });

  it('enrichHubWanRowsFromDeviceRoutes prevents global WAN from stealing another WAN fe80 dev route', () => {
    const rows = enrichHubWanRowsFromDeviceRoutes<WanRouteFormRow>(
      [{ ifName: 'ge0' }, { ifName: 'ge1' }],
      {
        ipv6_route: [
          { destination: '::/0', via: 'fe80::1', dev: 'ge1' },
          { destination: '::/0', via: '203::1' },
        ],
      },
    );
    expect(rows[0].ipv6Via).toBe('203::1');
    expect(rows[1].ipv6Via).toBe('fe80::1');
  });

  it('enrichHubWanRowsFromDeviceRoutes fills ipv4 dest when device omits dev', () => {
    const rows = enrichHubWanRowsFromDeviceRoutes<WanRouteFormRow>(
      [{ ifName: 'GigabitEthernet 0/8/0' }],
      { ipv4_route: [{ destination: '20.2.2.100/32', priority: 100 }] },
    );
    expect(rows[0].ipv4RouteDest).toBe('20.2.2.100/32');
    expect(rows[0].ipv4RoutePriority).toBe(100);
  });

  it('enrichHubWanRowsFromDeviceRoutes preserves inventory ipv6Via when set', () => {
    const rows = enrichHubWanRowsFromDeviceRoutes(
      [
        { ifName: 'ge0', ipv6Dest: '::/0', ipv6Via: '203::aa' },
        { ifName: 'ge1', ipv6Dest: '::/0', ipv6Via: '203::bb' },
      ],
      {
        ipv6_route: [
          { destination: '::/0', via: '203::33' },
          { destination: '::/0', via: '203::44' },
        ],
      },
    );
    expect(rows[0].ipv6Via).toBe('203::aa');
    expect(rows[1].ipv6Via).toBe('203::bb');
  });

  it('mergeHubWanFormRowsForWizard aligns edit tabs with device public WAN ifaces', () => {
    const merged = mergeHubWanFormRowsForWizard(
      [{ ifName: 'GigabitEthernet 2/2/0', ipv6: '203::22/64', ipv4RouteDest: '203.100.100.0/24' }],
      [
        { ifName: 'GigabitEthernet 2/2/0', ipv4: '203.100.100.22/24', ipv6: '203::22/64' },
        { ifName: 'GigabitEthernet 2/3/0', ipv4: '203.100.100.33/24', ipv6: '203::33/64' },
      ],
    );
    expect(merged).toHaveLength(2);
    expect(merged[0].ifName).toBe('GigabitEthernet 2/2/0');
    expect(merged[0].ipv4RouteDest).toBe('203.100.100.0/24');
    expect(merged[1].ifName).toBe('GigabitEthernet 2/3/0');
  });

  it('assertUniqueHubInventoryIfNames rejects duplicate wan or lan ifName and WAN∩LAN overlap', () => {
    expect(
      assertUniqueHubInventoryIfNames(
        [{ ifName: 'ge0' }, { ifName: 'ge0' }],
        [{ ifName: 'ge1' }],
      ),
    ).toContain('WAN');
    expect(
      assertUniqueHubInventoryIfNames(
        [{ ifName: 'GigabitEthernet 0/a/0' }, { ifName: 'gigabitethernet0/a/0' }],
        [{ ifName: 'GigabitEthernet 0/9/0' }],
      ),
    ).toContain('WAN');
    expect(
      assertUniqueHubInventoryIfNames(
        [{ ifName: 'ge0' }],
        [{ ifName: 'ge2' }, { ifName: 'ge2' }],
      ),
    ).toContain('LAN');
    expect(
      assertUniqueHubInventoryIfNames(
        [{ ifName: 'GigabitEthernet 0/9/0' }],
        [{ ifName: 'GigabitEthernet0/9/0' }],
      ),
    ).toContain('不能共用同一接口');
    expect(assertUniqueHubInventoryIfNames([{ ifName: 'ge0' }], [{ ifName: 'ge1' }])).toBeNull();
  });

  it('assertUniquePeWizardIfNames guards Spoke PE WAN∩LAN overlap and supports step-0 scope', () => {
    expect(
      assertUniquePeWizardIfNames({
        isHubPe: false,
        wanDev: 'GigabitEthernet 0/9/0',
        lanConfigs: [{ ifName: 'GigabitEthernet0/9/0' }],
        scope: 'wan',
      }),
    ).toBeNull();
    expect(
      assertUniquePeWizardIfNames({
        isHubPe: false,
        wanDev: 'GigabitEthernet 0/9/0',
        lanConfigs: [{ ifName: 'GigabitEthernet0/9/0' }],
        scope: 'all',
      }),
    ).toContain('不能共用同一接口');
    expect(
      assertUniquePeWizardIfNames({
        isHubPe: false,
        wanDev: 'GigabitEthernet 0/a/0',
        lanConfigs: [{ ifName: 'GigabitEthernet 0/9/0' }, { ifName: 'gigabitethernet0/9/0' }],
        scope: 'all',
      }),
    ).toContain('LAN');
    expect(
      assertUniquePeWizardIfNames({
        isHubPe: false,
        wanDev: 'GigabitEthernet 0/a/0',
        lanConfigs: [{ ifName: 'GigabitEthernet 0/9/0' }],
        scope: 'all',
      }),
    ).toBeNull();
  });
});
