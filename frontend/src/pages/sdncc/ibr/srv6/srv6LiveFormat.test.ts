import type { Srv6HaSlotRuntime } from '../../../../services/api';
import {
  evaluateCeHaDisplay,
  formatBytes,
  formatTrafficDirectionSnapshot,
  formatTrafficSnapshotLines,
  getSrv6RuntimeColumnMeta,
  inferSrv6HealthVerdict,
} from './srv6LiveFormat';

function haSlot(patch: Partial<Srv6HaSlotRuntime>): Srv6HaSlotRuntime {
  return {
    haGroupId: 'ha-1',
    haGroupName: 'CE1-CE2',
    memberRole: 'backup',
    lastLiveStatus: 'degraded_takeover',
    lastLiveSummary: '意图主离线，备节点已接管',
    lastLiveCheckedAt: '2026-12-16T02:00:00.000Z',
    primaryDown: true,
    peerVrUuid: 'ce-1',
    peerHealthStatus: 'OFFLINE',
    ...patch,
  };
}

describe('srv6LiveFormat', () => {
  it('infers SRv6 health verdict cleanly', () => {
    expect(inferSrv6HealthVerdict(null)).toBe('unknown');
    expect(
      inferSrv6HealthVerdict({
        verdict: 'degraded',
        steps: [{ key: 'bgp', status: 'pass', message: 'ok' }],
      }),
    ).toBe('degraded');
    expect(
      inferSrv6HealthVerdict({
        steps: [
          { key: 'bgp', status: 'pass', message: 'ok' },
          { key: 'ceReach', status: 'fail', message: 'timeout' },
        ],
      }),
    ).toBe('critical');
    expect(
      inferSrv6HealthVerdict({
        steps: [
          { key: 'bgp', status: 'pass', message: 'ok' },
          { key: 'privateBgp', status: 'skip', message: 'skip' },
        ],
      }),
    ).toBe('healthy');
  });

  it('evaluates CE HA badge states accurately across takeover, failover and critical', () => {
    expect(evaluateCeHaDisplay(haSlot({ memberRole: 'backup', primaryDown: true }))).toMatchObject({
      kind: 'taking_over',
      tagText: 'CE1-CE2 · 接管中',
      tagColor: 'orange',
    });
    expect(evaluateCeHaDisplay(haSlot({ memberRole: 'primary', primaryDown: true, peerHealthStatus: 'ONLINE' }))).toMatchObject({
      kind: 'failed_over',
      tagText: 'CE1-CE2 · 备接管',
      tagColor: 'orange',
    });
    expect(evaluateCeHaDisplay(haSlot({ memberRole: 'primary', primaryDown: false }))).toMatchObject({
      kind: 'solo_primary',
      tagText: 'CE1-CE2 · 单机',
      tagColor: 'orange',
    });
    expect(
      evaluateCeHaDisplay(
        haSlot({ memberRole: 'backup', lastLiveStatus: 'failover_active', peerHealthStatus: 'ONLINE' }),
      ),
    ).toMatchObject({
      kind: 'switched_active',
      tagText: 'CE1-CE2 · 主用',
      tagColor: 'gold',
    });
    expect(
      evaluateCeHaDisplay(haSlot({ lastLiveStatus: 'critical' })),
    ).toMatchObject({
      kind: 'critical',
      tagText: 'CE1-CE2 · 异常',
      tagColor: 'red',
    });
    expect(
      evaluateCeHaDisplay(haSlot({ lastLiveStatus: 'healthy', peerHealthStatus: 'OFFLINE' })),
    ).toMatchObject({
      kind: 'none',
      tagText: 'CE1-CE2 · 对端离线',
      tagColor: 'orange',
    });
  });

  it('computes runtime column metadata including backup takeover green healthy and critical peer coverage', () => {
    // 备隧道自身 4 项全通，即使关联 CE 处于 HA 降级接管，运行状态列仍保持绿「健康」（靠 CE 列橙色 HA 标签提醒）
    const backupMeta = getSrv6RuntimeColumnMeta({
      status: 'healthy',
      hasOfflineEndpoint: false,
      haA: haSlot({ memberRole: 'backup', primaryDown: true }),
      haB: null,
    });
    expect(backupMeta.label).toBe('健康');
    expect(backupMeta.color).toBe('green');
    expect(backupMeta.extraTip).toContain('接管');

    const uninspectedTakeover = getSrv6RuntimeColumnMeta({
      status: null,
      hasOfflineEndpoint: false,
      haA: haSlot({ memberRole: 'backup', primaryDown: true }),
      haB: null,
    });
    expect(uninspectedTakeover.label).toBe('未巡检');
    expect(uninspectedTakeover.color).toBeUndefined();
    expect(uninspectedTakeover.extraTip).toContain('接管');

    // 主隧道自身故障，且 HA 备端在线承接 -> 红「故障」+ 提示已由备端承接
    const primaryMeta = getSrv6RuntimeColumnMeta({
      status: 'critical',
      hasOfflineEndpoint: true,
      haA: haSlot({ memberRole: 'primary', primaryDown: true, peerHealthStatus: 'ONLINE' }),
      haB: null,
    });
    expect(primaryMeta.label).toBe('故障');
    expect(primaryMeta.color).toBe('red');
    expect(primaryMeta.extraTip).toContain('HA 备端隧道承接');

    expect(
      getSrv6RuntimeColumnMeta({ status: 'healthy', hasOfflineEndpoint: true }),
    ).toEqual({ label: '健康 · 端点离线', color: 'orange', extraTip: undefined });
  });

  it('formats cumulative traffic bytes and snapshot lines', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.00 MB');
    expect(
      formatTrafficDirectionSnapshot({
        state: 'hub_aggregate',
        goodTotal: { packets: 100, bytes: 2 * 1024 * 1024 },
      }),
    ).toBe('2.00 MB（共用）');
    expect(formatTrafficDirectionSnapshot({ state: 'not_effective' })).toBe('未生效');

    const lines = formatTrafficSnapshotLines({
      checkedAt: '2026-12-16T02:00:00.000Z',
      source: 'health',
      aToB: { state: 'sampling', localsid: '2200::1', goodTotal: { packets: 10, bytes: 1024 } },
      bToA: { state: 'active', localsid: '2100::1', goodTotal: { packets: 20, bytes: 2048 } },
    });
    expect(lines?.aToB).toBe('A→B 1.0 KB');
    expect(lines?.bToA).toBe('B→A 2.0 KB');
    expect(lines?.tooltip).toContain('来源：健康巡检');
  });
});
