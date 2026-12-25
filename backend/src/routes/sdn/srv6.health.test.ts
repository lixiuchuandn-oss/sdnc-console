import {
  collectExpectedNeighbors,
  collectExpectedSidRoutes,
  createPrivateBgpProbeReuse,
  evaluateCeReach,
  evaluateNeighborGroup,
  evaluateSrv6HealthVerdict,
  findLiveNeighbor,
  formatCePingBlockedDetail,
  formatSrv6PingFailure,
  formatSrv6ProbeError,
  isBgpSessionUp,
  isSidRouteExpectation,
  normalizeNeighborIp,
  resolvePublicBgpIndex,
  sanitizeSrv6HealthReport,
  sanitizeSrv6StepMessage,
  sidRoutePresentInLive,
  type BgpProbeResult,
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

  test('collectExpectedSidRoutes and sidRoutePresentInLive handle fe80 link-local via with dev', () => {
    const routes = collectExpectedSidRoutes({
      tunnel: {
        peA: 'pe-a',
        peB: 'pe-b',
        injectedDelta: {
          peA: {
            ipv6Routes: [
              {
                destination: '240f:20b::/64',
                via: 'fe80::f816:3eff:fe1a:a71e',
                dev: 'GigabitEthernet 0/3/0',
              },
              { destination: '::/0', vrf: 7, via: 'nexthop-vrf 0' },
            ],
          },
        },
      },
    });
    expect(routes).toEqual([
      {
        slot: 'peA',
        vrUuid: 'pe-a',
        destination: '240f:20b::/64',
        via: 'fe80::f816:3eff:fe1a:a71e',
      },
    ]);

    expect(
      sidRoutePresentInLive(
        [
          {
            raw: 'S>* 240f:20b::/64 [1/0] via FE80::F816:3EFF:FE1A:A71E, GigabitEthernet0/3/0, weight 1, 00:01:00',
            protocol: 'S>*',
            prefix: '240f:20b::/64',
            next_hop: 'FE80::F816:3EFF:FE1A:A71E',
            interface: 'GigabitEthernet0/3/0',
          },
        ],
        '',
        '240f:20b::/64',
        'fe80::f816:3eff:fe1a:a71e',
      ),
    ).toBe(true);

    expect(
      sidRoutePresentInLive(
        [],
        'S>* 240F:20B::/64 [1/0] via FE80::F816:3EFF:FE1A:A71E, GigabitEthernet0/3/0, weight 1, 00:01:00',
        '240f:20b::/64',
        'fe80::f816:3eff:fe1a:a71e',
      ),
    ).toBe(true);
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
      ]),
    ).toEqual({ verdict: 'degraded', summary: '1 项存在降级提示：BGP 私网邻居' });
    expect(
      evaluateSrv6HealthVerdict([
        { key: 'bgp', status: 'warn', message: 'warn' },
        { key: 'ceReach', status: 'fail', message: 'Command failed: raw output' },
      ]),
    ).toEqual({ verdict: 'critical', summary: '1 项未通过：CE A → CE B 可达性；1 项警告' });
    const multiFail = evaluateSrv6HealthVerdict([
      { key: 'privateBgp', status: 'fail', message: 'Command failed: raw' },
      { key: 'ceReach', status: 'fail', message: 'ping failed' },
    ]);
    expect(multiFail).toEqual({
      verdict: 'critical',
      summary: '2 项未通过：BGP 私网邻居、CE A → CE B 可达性',
    });
    expect(multiFail.summary).not.toContain('Command failed');
  });

  test('formatSrv6ProbeError maps CLI, daemon, transport and HTTP errors concisely', () => {
    const rawVbrasDown =
      "Command failed: /rhos/bin/clish --lock --log -x /rhos/etc/cli/enable-view -w configure-view --socket=/tmp/konfd.socket -c do show bgp summary clib_socket_init: connect (fd 4, '/run/vbras/cli.sock'): Connection refused Usage: sed [OPTION]... Output: clib_socket_init: connect (fd 4, '/run/vbras/cli.sock'): Connection refused";
    const mappedVbras = formatSrv6ProbeError(rawVbrasDown, 'probe');
    expect(mappedVbras).toBe('数据面服务（vbras）未运行');
    expect(mappedVbras).not.toContain('clish');
    expect(mappedVbras).not.toContain('sed');

    expect(
      formatSrv6ProbeError("connect to /tmp/konfd.socket: Connection refused", 'probe'),
    ).toBe('控制面服务（konfd）未运行');
    expect(
      formatSrv6ProbeError('Exiting: failed to connect to any daemons. Is the bgpd daemon running?', 'probe'),
    ).toBe('BGP 服务未运行');
    expect(
      formatSrv6ProbeError('该 IBR 尚未上报管理口 IP，无法访问设备 local-web', 'probe'),
    ).toBe('未上报管理口 IP');
    expect(
      formatSrv6ProbeError('无法连接设备 local-web（10.23.5.103:3000）：timeout of 30000ms exceeded', 'probe'),
    ).toBe('设备探测超时');
    expect(
      formatSrv6ProbeError('无法连接设备 local-web（10.23.5.103:3000）：connect ECONNREFUSED 10.23.5.103:3000', 'probe'),
    ).toBe('设备管理口不可达');
    expect(formatSrv6ProbeError('设备 local-web 返回 HTTP 401', 'probe')).toBe('设备鉴权失败');
    expect(formatSrv6ProbeError('设备 local-web 返回 HTTP 404', 'probe')).toBe('设备暂不支持该巡检接口');
    expect(formatSrv6ProbeError('设备 local-web 返回 HTTP 502', 'probe')).toBe('设备接口返回异常');
    expect(
      formatSrv6ProbeError('Command failed: /rhos/bin/clish -c show x Output: boom', 'probe'),
    ).toBe('设备命令执行失败');
    expect(
      formatSrv6ProbeError('Command failed: /rhos/bin/clish -c do ping 1.1.1.1 Output: boom', 'ping'),
    ).toBe('Ping 执行失败');
    expect(formatSrv6ProbeError('  自定义短提示  ', 'probe')).toBe('自定义短提示');
    expect(formatSrv6ProbeError('x'.repeat(100), 'probe')).toBe(`${'x'.repeat(79)}…`);
  });

  test('formatSrv6PingFailure summarizes stats and falls back cleanly', () => {
    expect(
      formatSrv6PingFailure('Command failed: /rhos/bin/clish -c do ping 34.1.1.3 Output: ...', {
        sent: 3,
        received: 0,
        packetLoss: '100%',
      }),
    ).toBe('不可达（发 3 收 0，丢包 100%）');

    expect(
      formatSrv6PingFailure(
        'Command failed: /rhos/bin/clish --lock -c do ping 34.1.1.3 repeat 3 Output: PING 34.1.1.3 (34.1.1.3) 56(84) bytes of data. --- 34.1.1.3 ping statistics --- 3 packets transmitted, 0 received, 100% packet loss, time 2029ms',
      ),
    ).toBe('不可达（发 3 收 0，丢包 100%）');

    expect(
      formatSrv6PingFailure('Network is unreachable', { sent: 0, received: 0, packetLoss: null }),
    ).toBe('不可达（无路由）');

    expect(
      formatSrv6PingFailure("clib_socket_init: connect (fd 4, '/run/vbras/cli.sock'): Connection refused", {
        sent: 0,
        received: 0,
        packetLoss: null,
      }),
    ).toBe('数据面服务（vbras）未运行');
  });

  test('sanitizeSrv6StepMessage and sanitizeSrv6HealthReport strip legacy raw CLI diagnostics', () => {
    const legacyPrivateMsg =
      "未通过 4/4：peA → 11.1.1.11：会话状态 Connect；peB → 23.1.1.3：会话状态 Connect；ceB → 23.1.1.2：设备不可达（Command failed: /rhos/bin/clish --lock --log -x /rhos/etc/cli/enable-view -w configure-view --socket=/tmp/konfd.socket -c do show bgp summary clib_socket_init: connect (fd 4, '/run/vbras/cli.sock'): Connection refused Usage: sed [OPTION]... GNU sed home page: <https://www.gnu.org/software/sed/>. Output: clib_socket_init: connect (fd 4, '/run/vbras/cli.sock'): Connection refused Usage: sed [OPTION]...）；ceA → 11.1.1.1：设备不可达（Command failed: /rhos/bin/clish --lock -c do show bgp summary clib_socket_init: connect (fd 4, '/run/vbras/cli.sock'): Connection refused）";
    const cleanedPrivate = sanitizeSrv6StepMessage(legacyPrivateMsg, 'privateBgp');
    expect(cleanedPrivate).toBe(
      '未通过 4/4：peA → 11.1.1.11：会话状态 Connect；peB → 23.1.1.3：会话状态 Connect；ceB → 23.1.1.2：数据面服务（vbras）未运行；ceA → 11.1.1.1：数据面服务（vbras）未运行',
    );
    expect(cleanedPrivate).not.toContain('Command failed');
    expect(cleanedPrivate).not.toContain('Usage: sed');
    expect(cleanedPrivate).not.toContain('/rhos/bin');

    const legacyPingMsg =
      'CE A → CE B LAN 34.1.1.3：Command failed: /rhos/bin/clish --lock --log -x /rhos/etc/cli/enable-view -w configure-view --socket=/tmp/konfd.socket -c do ping 34.1.1.3 repeat 3 Output: PING 34.1.1.3 (34.1.1.3) 56(84) bytes of data. --- 34.1.1.3 ping statistics --- 3 packets transmitted, 0 received, 100% packet loss, time 2029ms；CE B → CE A LAN 12.1.1.1：Command failed: /rhos/bin/clish -c do ping 12.1.1.1 repeat 3 Output: PING 12.1.1.1 (12.1.1.1) 56(84) bytes of data. --- 12.1.1.1 ping statistics --- 3 packets transmitted, 0 received, 100% packet loss, time 2031ms';
    const cleanedPing = sanitizeSrv6StepMessage(legacyPingMsg, 'ceReach');
    expect(cleanedPing).toBe(
      'CE A → CE B LAN 34.1.1.3：不可达（发 3 收 0，丢包 100%）；CE B → CE A LAN 12.1.1.1：不可达（发 3 收 0，丢包 100%）',
    );

    const sanitized = sanitizeSrv6HealthReport({
      tunnelId: 't-1',
      name: 'ce1-pe1-pe2-ce3',
      lifecycleStatus: 'available',
      topology: 'S',
      hubPeSlot: null,
      hubBindings: null,
      hasInjectedDelta: true,
      endpoints: [],
      checkedAt: '2026-12-16T06:07:00.000Z',
      verdict: 'critical',
      summary: `${legacyPrivateMsg}；${legacyPingMsg}`,
      steps: [
        { key: 'bgp', status: 'pass', message: 'BGP 公网邻居均已 Established（2）' },
        { key: 'privateBgp', status: 'fail', message: legacyPrivateMsg },
        { key: 'dataplane', status: 'pass', message: 'SRv6 SID 路由均已出现在设备 IPv6 表（2）' },
        { key: 'ceReach', status: 'fail', message: legacyPingMsg },
      ],
    });
    expect(sanitized.summary).toBe('2 项未通过：BGP 私网邻居、CE A → CE B 可达性');
    expect(sanitized.steps[1]?.message).toBe(cleanedPrivate);
    expect(sanitized.steps[3]?.message).toBe(cleanedPing);

    const cleanReport = sanitizeSrv6HealthReport({
      tunnelId: 't-2',
      name: 'clean',
      lifecycleStatus: 'available',
      topology: 'S',
      hubPeSlot: null,
      hubBindings: null,
      hasInjectedDelta: true,
      endpoints: [],
      checkedAt: '2026-12-16T06:07:00.000Z',
      verdict: 'healthy',
      summary: '全部通过',
      steps: [{ key: 'bgp', status: 'pass', message: 'BGP 公网邻居均已 Established（2）' }],
    });
    expect(cleanReport.summary).toBe('全部通过');
  });

  test('formatCePingBlockedDetail classifies blocking probe errors vs non-blocking errors', () => {
    const blockingErrors = [
      '数据面服务（vbras）未运行',
      '控制面服务（konfd）未运行',
      '设备管理口不可达',
      '设备探测超时',
      '未上报管理口 IP',
    ];
    for (const err of blockingErrors) {
      expect(formatCePingBlockedDetail(err)).toBe(`源端${err}，未发起探测`);
    }

    const mapped = formatSrv6ProbeError(
      "clib_socket_init: connect '/run/vbras/cli.sock': Connection refused",
    );
    expect(formatCePingBlockedDetail(mapped)).toBe(
      '源端数据面服务（vbras）未运行，未发起探测',
    );

    const nonBlockingErrors: Array<string | null | undefined> = [
      'BGP 服务未运行',
      '设备鉴权失败',
      '设备暂不支持该巡检接口',
      '设备接口返回异常',
      '设备命令执行失败',
      null,
      undefined,
      '',
    ];
    for (const err of nonBlockingErrors) {
      expect(formatCePingBlockedDetail(err)).toBeNull();
    }
  });

  test('evaluateCeReach skips ping only for blocked source CE and keeps fail status', async () => {
    const tunnel = {
      ceA: 'ce-a',
      ceB: 'ce-b',
      endpointFingerprint: {
        ceA: { lanIpv4: '12.1.1.1' },
        ceB: { lanIpv4: '34.1.1.3' },
      },
    };

    const pingBothBlocked = jest.fn(async () => ({ ok: true, detail: 'unreachable' }));
    const bothBlockedStep = await evaluateCeReach(tunnel, {
      getSourceProbeError: async () => '数据面服务（vbras）未运行',
      ping: pingBothBlocked,
    });
    expect(pingBothBlocked).not.toHaveBeenCalled();
    expect(bothBlockedStep).toEqual({
      key: 'ceReach',
      status: 'fail',
      message:
        'CE A → CE B LAN 34.1.1.3：源端数据面服务（vbras）未运行，未发起探测；CE B → CE A LAN 12.1.1.1：源端数据面服务（vbras）未运行，未发起探测',
    });
    expect(evaluateSrv6HealthVerdict([bothBlockedStep]).verdict).toBe('critical');
    expect(sanitizeSrv6StepMessage(bothBlockedStep.message, 'ceReach')).toBe(
      bothBlockedStep.message,
    );

    const pingOneBlockedFail = jest.fn(async () => ({
      ok: false,
      detail: '不可达（发 3 收 0，丢包 100%）',
    }));
    const oneBlockedFailStep = await evaluateCeReach(tunnel, {
      getSourceProbeError: async (vrUuid) =>
        vrUuid === 'ce-b' ? '数据面服务（vbras）未运行' : null,
      ping: pingOneBlockedFail,
    });
    expect(pingOneBlockedFail).toHaveBeenCalledTimes(1);
    expect(pingOneBlockedFail).toHaveBeenCalledWith('ce-a', '34.1.1.3');
    expect(oneBlockedFailStep.status).toBe('fail');
    expect(oneBlockedFailStep.message).toContain(
      'CE A → CE B LAN 34.1.1.3：不可达（发 3 收 0，丢包 100%）',
    );
    expect(oneBlockedFailStep.message).toContain(
      'CE B → CE A LAN 12.1.1.1：源端数据面服务（vbras）未运行，未发起探测',
    );

    const pingOneBlockedPass = jest.fn(async () => ({
      ok: true,
      detail: '34.1.1.3 可达，丢包 0%',
    }));
    const oneBlockedPassStep = await evaluateCeReach(tunnel, {
      getSourceProbeError: async (vrUuid) =>
        vrUuid === 'ce-b' ? '数据面服务（vbras）未运行' : null,
      ping: pingOneBlockedPass,
    });
    expect(pingOneBlockedPass).toHaveBeenCalledTimes(1);
    expect(pingOneBlockedPass).toHaveBeenCalledWith('ce-a', '34.1.1.3');
    expect(oneBlockedPassStep).toEqual({
      key: 'ceReach',
      status: 'fail',
      message: 'CE B → CE A LAN 12.1.1.1：源端数据面服务（vbras）未运行，未发起探测',
    });

    const pingNonBlocking = jest.fn(async (_from: string, target: string) => ({
      ok: true,
      detail: `${target} 可达，丢包 0%`,
    }));
    const nonBlockingStep = await evaluateCeReach(tunnel, {
      getSourceProbeError: async (vrUuid) =>
        vrUuid === 'ce-a' ? 'BGP 服务未运行' : null,
      ping: pingNonBlocking,
    });
    expect(pingNonBlocking).toHaveBeenCalledTimes(2);
    expect(nonBlockingStep.status).toBe('pass');

    const pingRecovered = jest.fn(async (_from: string, target: string) => ({
      ok: true,
      detail: `${target} 可达，丢包 0%`,
    }));
    const recoveredStep = await evaluateCeReach(tunnel, {
      getSourceProbeError: async () => null,
      ping: pingRecovered,
    });
    expect(pingRecovered).toHaveBeenCalledTimes(2);
    expect(recoveredStep.status).toBe('pass');
  });

  test('createPrivateBgpProbeReuse deduplicates concurrent probes and falls back when VR absent', async () => {
    const tunnel = {
      ceA: 'ce-a',
      ceB: 'ce-b',
      endpointFingerprint: {
        ceA: { lanIpv4: '12.1.1.1' },
        ceB: { lanIpv4: '34.1.1.3' },
      },
    };
    const privateExpectations = [
      { slot: 'ceA' as const, vrUuid: 'ce-a', remoteIp: '11.1.1.1', kind: 'private' as const },
    ];
    const loadRows = jest.fn(
      async (_vrUuid: string): Promise<BgpProbeResult> => ({
        ok: false,
        error: '数据面服务（vbras）未运行',
      }),
    );
    const ping = jest.fn(async () => ({
      ok: false,
      detail: '不可达（发 3 收 0，丢包 100%）',
    }));

    const { loadPrivateBgpRows, getSourceProbeError } = createPrivateBgpProbeReuse(
      privateExpectations,
      loadRows,
    );

    const [ceReachStep, privateStep] = await Promise.all([
      evaluateCeReach(tunnel, { getSourceProbeError, ping }),
      evaluateNeighborGroup(privateExpectations, 'private', loadPrivateBgpRows),
    ]);

    expect(loadRows).toHaveBeenCalledTimes(1);
    expect(loadRows).toHaveBeenCalledWith('ce-a');
    expect(loadRows).not.toHaveBeenCalledWith('ce-b');
    expect(ping).toHaveBeenCalledTimes(1);
    expect(ping).not.toHaveBeenCalledWith('ce-a', expect.anything());
    expect(ping).toHaveBeenCalledWith('ce-b', '12.1.1.1');
    expect(privateStep.status).toBe('fail');
    expect(ceReachStep.status).toBe('fail');
    expect(ceReachStep.message).toContain(
      'CE A → CE B LAN 34.1.1.3：源端数据面服务（vbras）未运行，未发起探测',
    );
  });
});
