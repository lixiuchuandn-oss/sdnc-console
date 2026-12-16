import {
  formatBytes,
  formatSrv6DisplayText,
  formatTrafficDirectionSnapshot,
  formatTrafficSnapshotLines,
  getSrv6RuntimeColumnMeta,
  inferSrv6HealthVerdict,
} from './srv6LiveFormat';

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

  it('computes runtime column metadata cleanly without HA context', () => {
    expect(
      getSrv6RuntimeColumnMeta({ status: null, hasOfflineEndpoint: false }),
    ).toEqual({ label: '未巡检' });

    expect(
      getSrv6RuntimeColumnMeta({ status: 'unknown', hasOfflineEndpoint: true }),
    ).toEqual({ label: '未巡检 · 端点离线', color: 'orange' });

    expect(
      getSrv6RuntimeColumnMeta({ status: 'healthy', hasOfflineEndpoint: false }),
    ).toEqual({ label: '健康', color: 'green' });

    expect(
      getSrv6RuntimeColumnMeta({ status: 'healthy', hasOfflineEndpoint: true }),
    ).toEqual({ label: '健康 · 端点离线', color: 'orange' });

    expect(
      getSrv6RuntimeColumnMeta({ status: 'degraded', hasOfflineEndpoint: false }),
    ).toEqual({ label: '降级', color: 'orange' });

    expect(
      getSrv6RuntimeColumnMeta({ status: 'critical', hasOfflineEndpoint: true }),
    ).toEqual({ label: '故障', color: 'red' });
  });

  it('guards display text against raw CLI diagnostics and excessive length', () => {
    expect(formatSrv6DisplayText('')).toBe('');
    expect(formatSrv6DisplayText('  2 项未通过：BGP   私网邻居  ')).toBe(
      '2 项未通过：BGP 私网邻居',
    );
    expect(formatSrv6DisplayText('abcdefghij', 6)).toBe('abcde…');
    expect(
      formatSrv6DisplayText(
        "Command failed: /rhos/bin/clish -c do show bgp clib_socket_init: connect (fd 4, '/run/vbras/cli.sock'): Connection refused Usage: sed [OPTION]...",
      ),
    ).toBe('设备探测异常，请重新巡检或查看服务端日志');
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
