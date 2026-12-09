import { TOWER_HUB_INVENTORY_KEY, type HubInventory } from './hubPeInventory';
import {
  applyPeWizardReferencedChanges,
  collectBoundHubWanIfNames,
  collectBoundHubWanTunnelNames,
  isHubWanIfNameLocked,
  lockedWanFieldChanges,
  savedHubWanIfNamesFromConfig,
  tunnelNamesForHubWanIf,
} from './peWizardReferencedPatch';

const strippedHubCfg = (): Record<string, unknown> => ({
  role: 'HUB_PE',
  interfaces_GigabitEthernet: [
    {
      name: 'GigabitEthernet 0/7/0',
      ipv4_static: '20.1.1.100/24',
      ipv6_static: '2200::100/64',
      ipv6_nd_proxy: '2200::1:0:0:100',
    },
    {
      name: 'GigabitEthernet 0/a/0',
      ipv4_static: '60.1.1.100/24',
      ipv6_static: '2500::100/24',
      ipv6_nd_proxy: '2200::1:0:0:100',
    },
    {
      name: 'GigabitEthernet 0/8/0',
      vrf: 9999,
      ipv4_static: '11.1.1.2/24',
    },
    {
      name: 'GigabitEthernet 0/b/0',
      vrf: 9888,
      ipv4_static: '31.1.1.2/24',
    },
  ],
  ipv4_route: [
    { destination: '10.1.1.0/24', dev: 'GigabitEthernet 0/7/0', priority: 100 },
    { destination: '50.1.1.0/24', dev: 'GigabitEthernet 0/a/0', priority: 100 },
  ],
  ipv6_route: [
    { destination: '2100::/64', via: '2200::1' },
    { destination: '2500::/64', via: '2600::1' },
    { destination: '::/0', vrf: 9999, via: 'nexthop-vrf 0' },
  ],
  pe: {
    publicConfig: {
      wanName: 'GigabitEthernet 0/7/0',
      wanIpv4: '20.1.1.100/24',
      wanIpv6: '2200::100/64',
      wanNdProxyIfNames: ['GigabitEthernet 0/7/0', 'GigabitEthernet 0/a/0'],
    },
    lanConfig: [
      { vrf: 9999, lanName: 'GigabitEthernet 0/8/0', ipv4: '11.1.1.2/24', lanBgp: { asn: 202, routerId: '11.1.1.2' } },
      { vrf: 9888, lanName: 'GigabitEthernet 0/b/0', ipv4: '31.1.1.2/24', lanBgp: { asn: 202, routerId: '31.1.1.2' } },
    ],
  },
});

const statusHubInventory: HubInventory = {
  wan: [
    {
      id: 'w1',
      ifName: 'GigabitEthernet 0/7/0',
      ipv4: '20.1.1.100/24',
      ipv6: '2200::100/64',
      ipv4RouteDest: '10.1.1.0/24',
      ipv4RoutePriority: 100,
      ipv6Dest: '2100::/64',
      ipv6Via: '2200::1',
      source: 'role_wizard',
      createdAt: '2026-12-09',
    },
    {
      id: 'w2',
      ifName: 'GigabitEthernet 0/a/0',
      ipv4: '60.1.1.100/24',
      ipv6: '2500::100/24',
      ipv4RouteDest: '50.1.1.0/24',
      ipv4RoutePriority: 100,
      ipv6Dest: '2500::/64',
      ipv6Via: '2600::1',
      source: 'role_wizard',
      createdAt: '2026-12-09',
    },
  ],
  lan: [],
};

const wanFormRows = () => [
  {
    ifName: 'GigabitEthernet 0/7/0',
    ipv4: '20.1.1.100/24',
    ipv6: '2200::100/64',
    ipv4RouteDest: '10.1.1.0/24',
    ipv4RoutePriority: 100,
    ipv6Dest: '2100::/64',
    ipv6Via: '2200::1',
    ndProxy: true,
  },
  {
    ifName: 'GigabitEthernet 0/a/0',
    ipv4: '60.1.1.100/24',
    ipv6: '2500::100/24',
    ipv4RouteDest: '50.1.1.0/24',
    ipv4RoutePriority: 100,
    ipv6Dest: '2500::/64',
    ipv6Via: '2600::1',
    ndProxy: true,
  },
];

describe('Hub 多 WAN 隧道绑定锁定与按 WAN 精准提示', () => {
  it('从 hub-status 收集多 WAN 绑定口名与各自绑定隧道名', () => {
    const status = {
      portRegistry: [
        { wanIf: 'GigabitEthernet 0/7/0', tunnelName: 'test1-1205' },
        { wanIf: 'GigabitEthernet 0/a/0', tunnelName: 'pe5-pe2' },
      ],
      tunnels: [
        { tunnelName: 'test1-1205', hubBindings: { wanIf: 'GigabitEthernet 0/7/0' } },
        { tunnelName: 'extra-t', hubBindings: { wanIf: 'GigabitEthernet0/7/0' } },
      ],
    };
    expect([...collectBoundHubWanIfNames(status)].sort()).toEqual([
      'GigabitEthernet 0/7/0',
      'GigabitEthernet 0/a/0',
    ]);
    const byWan = collectBoundHubWanTunnelNames(status);
    expect(tunnelNamesForHubWanIf('GigabitEthernet 0/7/0', byWan)).toEqual(['test1-1205', 'extra-t']);
    expect(tunnelNamesForHubWanIf('GigabitEthernet0/a/0', byWan)).toEqual(['pe5-pe2']);
  });

  it('config_json 剥离 inventory 后，双 WAN 双隧道全锁；仅 WAN #1 绑定时 WAN #2 解锁', () => {
    const cfg = strippedHubCfg();
    const saved = savedHubWanIfNamesFromConfig(cfg);
    expect([...saved].sort()).toEqual(['GigabitEthernet 0/7/0', 'GigabitEthernet 0/a/0']);
    // VRF 内网口不会被误认作 WAN
    expect(saved.has('GigabitEthernet 0/8/0')).toBe(false);
    expect(saved.has('GigabitEthernet 0/b/0')).toBe(false);

    const bothBound = new Set(['GigabitEthernet 0/7/0', 'GigabitEthernet 0/a/0']);
    expect(isHubWanIfNameLocked('GigabitEthernet 0/7/0', bothBound, saved)).toBe(true);
    expect(isHubWanIfNameLocked('GigabitEthernet 0/a/0', bothBound, saved)).toBe(true);

    const onlyWan1Bound = new Set(['GigabitEthernet 0/7/0']);
    expect(isHubWanIfNameLocked('GigabitEthernet 0/7/0', onlyWan1Bound, saved)).toBe(true);
    expect(isHubWanIfNameLocked('GigabitEthernet 0/a/0', onlyWan1Bound, saved)).toBe(false);

    // hub-status 查询失败（null）时 fail-closed：两块已保存 WAN 全锁
    expect(isHubWanIfNameLocked('GigabitEthernet 0/7/0', null, saved)).toBe(true);
    expect(isHubWanIfNameLocked('GigabitEthernet 0/a/0', null, saved)).toBe(true);
    expect(isHubWanIfNameLocked('GigabitEthernet 0/c/0', null, saved)).toBe(false);
  });

  it('lockedWanFieldChanges 拦截绑定 WAN #2 删除或修改 IPv6，未绑定时放行', () => {
    const cfg = strippedHubCfg();
    const bothBound = new Set(['GigabitEthernet 0/7/0', 'GigabitEthernet 0/a/0']);

    expect(
      lockedWanFieldChanges(cfg, [wanFormRows()[0]], {
        boundWanIfNames: bothBound,
        existingHubInventory: statusHubInventory,
      }),
    ).toEqual(['WAN GigabitEthernet 0/a/0：不可删除（已被隧道引用）']);

    const mutatedRows = wanFormRows();
    mutatedRows[1].ipv6 = '2500::200/64';
    expect(
      lockedWanFieldChanges(cfg, mutatedRows, {
        boundWanIfNames: bothBound,
        existingHubInventory: statusHubInventory,
      }),
    ).toEqual(['WAN GigabitEthernet 0/a/0：IPv6 2500::100/24→2500::200/64']);

    // 删去第 2 条隧道后 WAN #2 解锁，删除或改 IPv6 不报冲突
    const onlyWan1 = new Set(['GigabitEthernet 0/7/0']);
    expect(
      lockedWanFieldChanges(cfg, [wanFormRows()[0]], {
        boundWanIfNames: onlyWan1,
        existingHubInventory: statusHubInventory,
      }),
    ).toEqual([]);
    expect(
      lockedWanFieldChanges(cfg, mutatedRows, {
        boundWanIfNames: onlyWan1,
        existingHubInventory: statusHubInventory,
      }),
    ).toEqual([]);
  });

  it('applyPeWizardReferencedChanges 拦截绑定 WAN #2 修改，并允许删除未绑定 WAN #2 且清理残留', () => {
    const cfg = strippedHubCfg();
    const bothBound = new Set(['GigabitEthernet 0/7/0', 'GigabitEthernet 0/a/0']);

    const blocked = applyPeWizardReferencedChanges(
      cfg,
      { hubWanInventory: [wanFormRows()[0]] } as any,
      {
        isHubPe: true,
        existingHubInventory: statusHubInventory,
        boundWanIfNames: bothBound,
      },
    );
    expect(blocked.changedLabels).toEqual([]);
    expect(blocked.blockedReasons).toEqual(['WAN GigabitEthernet 0/a/0：不可删除（已被隧道引用）']);

    const onlyWan1 = new Set(['GigabitEthernet 0/7/0']);
    const allowed = applyPeWizardReferencedChanges(
      cfg,
      {
        hubWanInventory: [wanFormRows()[0]],
        lanConfigs: [
          { vrf: 9999, ifName: 'GigabitEthernet 0/8/0', ipv4: '11.1.1.2/24', asn: 202, routerId: '11.1.1.2' },
          { vrf: 9888, ifName: 'GigabitEthernet 0/b/0', ipv4: '31.1.1.2/24', asn: 202, routerId: '31.1.1.2' },
        ],
      } as any,
      {
        isHubPe: true,
        existingHubInventory: statusHubInventory,
        boundWanIfNames: onlyWan1,
      },
    );
    expect(allowed.blockedReasons).toBeUndefined();
    expect(allowed.changedLabels.some((l) => l.includes('移除未绑定 WAN 口') && l.includes('0/a/0'))).toBe(true);
    expect(
      (allowed.cfg.interfaces_GigabitEthernet as Array<{ name: string }>).some((i) =>
        i.name.includes('0/a/0'),
      ),
    ).toBe(false);
    expect(
      (allowed.cfg.ipv4_route as Array<{ dev?: string }>).some((r) => String(r.dev).includes('0/a/0')),
    ).toBe(false);
    const v6 = allowed.cfg.ipv6_route as Array<{ destination: string; vrf?: number }>;
    expect(v6.some((r) => r.destination === '2500::/64')).toBe(false);
    expect(v6.some((r) => r.destination === '2100::/64')).toBe(true);
    expect(v6.some((r) => r.vrf === 9999)).toBe(true);
    expect(((allowed.cfg.pe as any).publicConfig.wanNdProxyIfNames as string[])).toEqual([
      'GigabitEthernet 0/7/0',
    ]);
    expect(((allowed.cfg as any)[TOWER_HUB_INVENTORY_KEY].wan as Array<{ ifName: string }>).map((w) => w.ifName)).toEqual([
      'GigabitEthernet 0/7/0',
    ]);
  });
});
