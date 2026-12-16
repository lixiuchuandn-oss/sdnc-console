import {
  buildSrv6TunnelRuntimeProjection,
  readVrHealthStatus,
  shouldClearSrv6HealthOnUpdate,
} from './srv6.runtimeView';

describe('srv6.runtimeView', () => {
  it('reads uppercased health_status from vr_cache_basic JSON', () => {
    expect(readVrHealthStatus(JSON.stringify({ health_status: 'offline' }))).toBe('OFFLINE');
    expect(readVrHealthStatus(JSON.stringify({ healthStatus: 'online' }))).toBe('ONLINE');
    expect(readVrHealthStatus('not-json')).toBeNull();
    expect(readVrHealthStatus(null)).toBeNull();
  });

  it('hydrates tunnel runtime projection without haRuntime and tolerates corrupt JSON', () => {
    const healthMap = new Map<string, string | null>([
      ['pe-1', 'ONLINE'],
      ['pe-2', 'ONLINE'],
      ['ce-1', 'OFFLINE'],
      ['ce-2', 'ONLINE'],
    ]);

    const broken = buildSrv6TunnelRuntimeProjection(
      {
        peA: 'pe-1',
        peB: 'pe-2',
        ceA: 'ce-1',
        ceB: 'ce-2',
        lastHealthStatus: 'unknown',
        lastHealthReportJson: '{bad',
        lastHealthCheckedAt: null,
        lastTrafficSnapshotJson: '{bad',
      },
      healthMap,
    );
    expect(broken.endpointRuntime.ceA.healthStatus).toBe('OFFLINE');
    expect(broken.lastHealthReport).toBeNull();
    expect(broken.lastTrafficSnapshot).toBeNull();
    expect('haRuntime' in broken).toBe(false);

    const valid = buildSrv6TunnelRuntimeProjection(
      {
        peA: 'pe-1',
        peB: 'pe-2',
        ceA: 'ce-1',
        ceB: 'ce-2',
        lastHealthStatus: null,
        lastHealthCheckedAt: null,
        lastHealthReportJson: JSON.stringify({
          tunnelId: 't1',
          name: 't1',
          lifecycleStatus: 'available',
          verdict: 'healthy',
          summary: '全部通过',
          checkedAt: '2026-12-16T02:00:00.000Z',
          steps: [{ key: 'bgp', status: 'pass', message: 'ok' }],
        }),
        lastTrafficSnapshotJson: JSON.stringify({
          checkedAt: '2026-12-16T02:00:00.000Z',
          source: 'health',
          aToB: { state: 'sampling', goodTotal: { packets: 10, bytes: 1200 } },
          bToA: { state: 'sampling', goodTotal: { packets: 20, bytes: 2400 } },
        }),
      },
      healthMap,
    );
    expect('haRuntime' in valid).toBe(false);
    expect(valid.endpointRuntime.ceA.healthStatus).toBe('OFFLINE');
    expect(valid.lastHealthStatus).toBe('healthy');
    expect(valid.lastHealthSummary).toBe('全部通过');
    expect(valid.lastHealthCheckedAt).toBe('2026-12-16T02:00:00.000Z');
    expect(valid.lastTrafficSnapshot?.aToB.goodTotal?.bytes).toBe(1200);
  });

  it('sanitizes legacy persisted health snapshots containing raw CLI diagnostics', () => {
    const healthMap = new Map<string, string | null>([['ce-1', 'OFFLINE']]);
    const legacyStepMsg =
      "未通过 1/1：ceA → 11.1.1.1：设备不可达（Command failed: /rhos/bin/clish --lock -c do show bgp summary clib_socket_init: connect (fd 4, '/run/vbras/cli.sock'): Connection refused Usage: sed [OPTION]...）";
    const projected = buildSrv6TunnelRuntimeProjection(
      {
        peA: 'pe-1',
        peB: 'pe-2',
        ceA: 'ce-1',
        ceB: 'ce-2',
        lastHealthStatus: 'critical',
        lastHealthCheckedAt: new Date('2026-12-16T02:00:00.000Z'),
        lastHealthReportJson: JSON.stringify({
          tunnelId: 't1',
          name: 'ce1-pe1-pe2-ce3',
          lifecycleStatus: 'available',
          verdict: 'critical',
          summary: legacyStepMsg,
          checkedAt: '2026-12-16T02:00:00.000Z',
          steps: [{ key: 'privateBgp', status: 'fail', message: legacyStepMsg }],
        }),
        lastTrafficSnapshotJson: null,
      },
      healthMap,
    );
    expect(projected.lastHealthSummary).toBe('1 项未通过：BGP 私网邻居');
    expect(projected.lastHealthReport?.steps[0]?.message).toBe(
      '未通过 1/1：ceA → 11.1.1.1：数据面服务（vbras）未运行',
    );
    expect(projected.lastHealthSummary).not.toContain('Command failed');
    expect(projected.lastHealthReport?.steps[0]?.message).not.toContain('Usage: sed');
  });

  it('clears persisted health only when endpoints or policy change', () => {
    const base = {
      peA: 'pe-1',
      peB: 'pe-2',
      ceA: 'ce-1',
      ceB: 'ce-2',
      tunnelTopology: 'S' as const,
      hubPeSlot: null,
      hubVrfMode: null,
      injectedDelta: { peA: { neighbors: [] } },
      endpointFingerprint: { ceA: { lanIpv4: '10.0.0.1' } },
      hubBindings: null,
    };
    expect(shouldClearSrv6HealthOnUpdate(base, { ...base })).toBe(false);
    expect(shouldClearSrv6HealthOnUpdate(base, { ...base, ceA: 'ce-3' })).toBe(true);
    expect(
      shouldClearSrv6HealthOnUpdate(base, {
        ...base,
        injectedDelta: { peA: { neighbors: [{ bgpIndex: 0, remote_ip: '1.1.1.1' }] } },
      }),
    ).toBe(true);
  });
});
