import { mergeOne } from './vrInstances';

describe('vrInstances mergeOne paasNicIdentity', () => {
  it('attaches normalized paasNicIdentity from cached device JSON', () => {
    const merged = mergeOne({
      uuid: 'vr-pe1',
      basicData: { uuid: 'vr-pe1', name: 'vr-PE1' },
      deviceData: {
        uuid: 'vr-pe1',
        role: 'SPOKE_PE',
        managementIp: '10.23.5.201',
        paasNicIdentityJson: JSON.stringify({
          wan: { name: 'GigabitEthernet0/7/0', ipv4: '10.1.1.100/24', ipv6: '2100::100/64' },
          lan: { name: 'GigabitEthernet0/8/0', ipv4: '12.1.1.1/24', ipv6: '' },
          wan_pci: '0000:00:07.0',
          lan_pci: '0000:00:08.0',
        }),
        paasNicIdentityUpdatedAt: '2026-12-09T06:00:00.000Z',
      },
    });

    expect(merged.paasNicIdentity).toEqual({
      wan: { name: 'GigabitEthernet0/7/0', ipv4: '10.1.1.100/24', ipv6: '2100::100/64' },
      lan: { name: 'GigabitEthernet0/8/0', ipv4: '12.1.1.1/24', ipv6: '' },
      wan_pci: '0000:00:07.0',
      lan_pci: '0000:00:08.0',
    });
    expect(merged.paas_nic_identity_updated_at).toBe('2026-12-09T06:00:00.000Z');
  });

  it('ignores malformed paasNicIdentityJson safely', () => {
    const merged = mergeOne({
      uuid: 'vr-bad',
      basicData: { uuid: 'vr-bad', name: 'vr-BAD' },
      deviceData: {
        uuid: 'vr-bad',
        paasNicIdentityJson: '{broken-json',
      },
    });

    expect(merged.paasNicIdentity).toBeUndefined();
  });
});
