import {
  enrichHaLiveStepMessage,
  formatHaLiveMemberRole,
  formatHaLiveStepSummary,
  formatIbrNameWithUuid,
  getHaLiveVerdictMeta,
  inferHaLiveVerdict,
  isHaLiveSnapshotStale,
  isPrimaryDownInReport,
  pickEffectiveIbrName,
} from './haGroupLiveFormat';

describe('haGroupLiveFormat', () => {
  it('formats IBR name with uuid without duplication', () => {
    expect(formatIbrNameWithUuid('vr-CE3', '787870796992049685')).toBe(
      'vr-CE3（787870796992049685）',
    );
    expect(formatIbrNameWithUuid(null, '787870796992049685')).toBe('787870796992049685');
    expect(formatIbrNameWithUuid('', '787870796992049685')).toBe('787870796992049685');
    expect(formatIbrNameWithUuid('787870796992049685', '787870796992049685')).toBe(
      '787870796992049685',
    );
    expect(formatIbrNameWithUuid('vr-CE4', '')).toBe('vr-CE4');
    expect(formatIbrNameWithUuid('', '')).toBe('—');
  });

  it('picks effective live name first and falls back to catalog name', () => {
    expect(pickEffectiveIbrName('vr-CE3', 'old-CE3', '787870796992049685')).toBe('vr-CE3');
    expect(
      pickEffectiveIbrName('787870796992049685', 'vr-CE3', '787870796992049685'),
    ).toBe('vr-CE3');
    expect(pickEffectiveIbrName(null, 'vr-CE3', '787870796992049685')).toBe('vr-CE3');
    expect(pickEffectiveIbrName('', '787870796992049685', '787870796992049685')).toBe('');
  });

  it('enriches bare uuid in step messages without double-formatting or prefix corruption', () => {
    const hints = [
      { role: 'primary' as const, vrUuid: '787870796992049685', name: 'vr-CE3' },
      { role: 'backup' as const, vrUuid: '787590309554144245', name: 'vr-CE4' },
    ];

    expect(
      enrichHaLiveStepMessage(
        '意图主 787870796992049685 未读到 show vrrp instances；意图备 787590309554144245 未读到 show vrrp instances',
        hints,
      ),
    ).toBe(
      '意图主 vr-CE3（787870796992049685） 未读到 show vrrp instances；意图备 vr-CE4（787590309554144245） 未读到 show vrrp instances',
    );

    const alreadyFormatted = '意图主 vr-CE3（787870796992049685） 未读到 show vrrp instances';
    expect(enrichHaLiveStepMessage(alreadyFormatted, hints)).toBe(alreadyFormatted);

    const longerPrefix = '意图主 787870796992049685999 未读到 show vrrp instances';
    expect(enrichHaLiveStepMessage(longerPrefix, hints)).toBe(longerPrefix);
  });

  it('resolves verdict metadata and primaryDown polarity accurately', () => {
    expect(getHaLiveVerdictMeta('healthy')).toEqual({
      ringValue: '正常',
      ringTone: 'is-ok',
      bannerTitle: '主备运行正常',
      tagLabel: '健康',
      tagColor: 'green',
    });
    expect(getHaLiveVerdictMeta('failover_active')).toMatchObject({
      ringValue: '已切换',
      ringTone: 'is-warn',
      tagLabel: '已切换',
      tagColor: 'gold',
    });
    expect(getHaLiveVerdictMeta('degraded_takeover', { primaryDown: true })).toMatchObject({
      ringValue: '降级',
      ringTone: 'is-warn',
      bannerTitle: '降级 · 备节点已接管',
      tagLabel: '降级 · 备接管',
      tagColor: 'orange',
    });
    expect(getHaLiveVerdictMeta('degraded_takeover', { primaryDown: false })).toMatchObject({
      ringValue: '降级',
      ringTone: 'is-warn',
      bannerTitle: '降级 · 主节点单机运行',
      tagLabel: '降级 · 单机',
      tagColor: 'orange',
    });
    expect(getHaLiveVerdictMeta('critical')).toMatchObject({
      ringValue: '异常',
      ringTone: 'is-bad',
      tagLabel: '故障',
      tagColor: 'red',
    });
    expect(getHaLiveVerdictMeta(null)).toMatchObject({
      ringValue: '—',
      ringTone: 'is-idle',
      tagLabel: '未巡检',
    });

    expect(
      isPrimaryDownInReport({
        members: [
          {
            role: 'primary',
            vrUuid: 'a',
            name: null,
            reachable: true,
            state: null,
            vrid: 1,
            virtualIps: [],
            vipInstalled: false,
            trackStatus: null,
            trackCommand: null,
            instancesReadable: false,
          },
          {
            role: 'backup',
            vrUuid: 'b',
            name: null,
            reachable: true,
            state: 'MASTER',
            vrid: 1,
            virtualIps: [],
            vipInstalled: true,
            trackStatus: null,
            trackCommand: null,
            instancesReadable: true,
          },
        ],
      }),
    ).toBe(true);
    expect(inferHaLiveVerdict({ verdict: 'degraded_takeover', steps: [] })).toBe('degraded_takeover');
    expect(
      inferHaLiveVerdict({
        steps: [{ key: 'role', status: 'warn', message: 'takeover' }],
      }),
    ).toBe('degraded_takeover');
  });

  it('formats step counts, snapshot staleness and member runtime role', () => {
    expect(formatHaLiveStepSummary({ pass: 1, warn: 1, fail: 0, skip: 1 })).toBe(
      '1 通过 · 1 警告 · 1 跳过',
    );
    expect(formatHaLiveStepSummary({ pass: 0, warn: 0, fail: 0, skip: 0 })).toBe('待巡检');

    const now = Date.parse('2026-12-15T12:00:00.000Z');
    expect(isHaLiveSnapshotStale('2026-12-15T11:40:00.000Z', now)).toBe(false);
    expect(isHaLiveSnapshotStale('2026-12-15T11:20:00.000Z', now)).toBe(true);
    expect(isHaLiveSnapshotStale(null, now)).toBe(false);

    expect(formatHaLiveMemberRole(undefined, false)).toEqual({ text: '待探测', tone: 'muted' });
    expect(
      formatHaLiveMemberRole(
        {
          reachable: true,
          instancesReadable: false,
          state: null,
          groupState: 'FAULT',
          instancesReason: 'vbras_down',
        },
        true,
      ),
    ).toEqual({ text: 'VBRAS 未运行 · 组 FAULT', tone: 'warn' });
    expect(
      formatHaLiveMemberRole(
        { reachable: true, instancesReadable: true, state: 'MASTER' },
        true,
      ),
    ).toEqual({ text: 'MASTER', tone: 'ok' });
    expect(
      formatHaLiveMemberRole(
        { reachable: false, instancesReadable: false, state: null },
        true,
      ),
    ).toEqual({ text: '不可达', tone: 'bad' });
  });
});
