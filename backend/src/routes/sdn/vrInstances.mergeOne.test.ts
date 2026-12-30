import { mergeOne } from './vrInstances';

describe('vrInstances mergeOne', () => {
  it('attaches vr_tower_vrctl and vr3_info without legacy paasNicIdentity', () => {
    const merged = mergeOne({
      uuid: 'vr-pe1',
      basicData: { uuid: 'vr-pe1', name: 'vr-PE1' },
      extendedData: {
        interfaces: [{ name: 'GigabitEthernet 0/7/0', ipv4_static: '10.1.1.100/24' }],
      },
      deviceData: {
        uuid: 'vr-pe1',
        role: 'SPOKE_PE',
        managementIp: '10.23.5.201',
        config_json: JSON.stringify({
          pe: { publicConfig: { wanName: 'GigabitEthernet 0/7/0' } },
        }),
      },
    });

    expect(merged.vr_tower_vrctl).toMatchObject({
      uuid: 'vr-pe1',
      role: 'SPOKE_PE',
      managementIp: '10.23.5.201',
    });
    expect(merged.vr3_info).toEqual({
      interfaces: [{ name: 'GigabitEthernet 0/7/0', ipv4_static: '10.1.1.100/24' }],
    });
    expect(merged.paasNicIdentity).toBeUndefined();
    expect(merged.paas_nic_identity_updated_at).toBeUndefined();
  });
});
