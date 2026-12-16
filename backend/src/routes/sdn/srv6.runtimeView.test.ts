import {
  buildCeHaRuntimeIndex,
  buildSrv6TunnelRuntimeProjection,
  parseHaGroupPrimaryDown,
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

  it('determines HA primaryDown polarity from stored live report JSON', () => {
    expect(
      parseHaGroupPrimaryDown(
        JSON.stringify({
          members: [
            { role: 'primary', reachable: true, instancesReadable: false, state: null },
            { role: 'backup', reachable: true, instancesReadable: true, state: 'MASTER' },
          ],
        }),
      ),
    ).toBe(true);
    expect(
      parseHaGroupPrimaryDown(
        JSON.stringify({
          members: [
            { role: 'primary', reachable: true, instancesReadable: true, state: 'MASTER' },
            { role: 'backup', reachable: true, instancesReadable: true, state: 'BACKUP' },
          ],
        }),
      ),
    ).toBe(false);
    expect(parseHaGroupPrimaryDown('{bad')).toBeNull();
  });

  it('builds CE HA runtime index with peer health status', () => {
    const healthMap = new Map<string, string | null>([
      ['ce-1', 'OFFLINE'],
      ['ce-2', 'ONLINE'],
    ]);
    const idx = buildCeHaRuntimeIndex(
      [
        {
          id: 'ha-1',
          name: 'CE1-CE2',
          lastLiveStatus: 'degraded_takeover',
          lastLiveCheckedAt: new Date('2026-12-16T01:00:00.000Z'),
          lastLiveReportJson: JSON.stringify({
            summary: '意图主 OFFLINE，已由备接管',
            members: [
              { role: 'primary', reachable: true, instancesReadable: false, state: null },
              { role: 'backup', reachable: true, instancesReadable: true, state: 'MASTER' },
            ],
          }),
          members: [
            { role: 'primary', vrUuid: 'ce-1' },
            { role: 'backup', vrUuid: 'ce-2' },
          ],
        },
      ],
      healthMap,
    );

    expect(idx.get('ce-1')).toMatchObject({
      haGroupId: 'ha-1',
      haGroupName: 'CE1-CE2',
      memberRole: 'primary',
      lastLiveStatus: 'degraded_takeover',
      primaryDown: true,
      peerVrUuid: 'ce-2',
      peerHealthStatus: 'ONLINE',
    });
    expect(idx.get('ce-2')).toMatchObject({
      haGroupId: 'ha-1',
      memberRole: 'backup',
      lastLiveStatus: 'degraded_takeover',
      primaryDown: true,
      peerVrUuid: 'ce-1',
      peerHealthStatus: 'OFFLINE',
    });
  });

  it('hydrates tunnel runtime projection and tolerates corrupt JSON', () => {
    const healthMap = new Map<string, string | null>([
      ['pe-1', 'ONLINE'],
      ['pe-2', 'ONLINE'],
      ['ce-1', 'OFFLINE'],
      ['ce-2', 'ONLINE'],
    ]);
    const haIdx = buildCeHaRuntimeIndex([], healthMap);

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
      haIdx,
    );
    expect(broken.endpointRuntime.ceA.healthStatus).toBe('OFFLINE');
    expect(broken.lastHealthReport).toBeNull();
    expect(broken.lastTrafficSnapshot).toBeNull();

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
      haIdx,
    );
    expect(valid.lastHealthStatus).toBe('healthy');
    expect(valid.lastHealthSummary).toBe('全部通过');
    expect(valid.lastHealthCheckedAt).toBe('2026-12-16T02:00:00.000Z');
    expect(valid.lastTrafficSnapshot?.aToB.goodTotal?.bytes).toBe(1200);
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
