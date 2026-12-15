import {
  enrichHaLiveStepMessage,
  formatIbrNameWithUuid,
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
});
