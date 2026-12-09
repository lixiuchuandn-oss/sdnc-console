import { pushVRConfig } from './vrConfigDeploy';
import { vrController } from './vrController';

jest.mock('../../config/database', () => ({
  AppDataSource: {
    getRepository: jest.fn(),
  },
}));

jest.mock('./vrController', () => ({
  vrController: {
    getVRConfig: jest.fn(),
    updateVRConfig: jest.fn(),
  },
}));

const { AppDataSource } = jest.requireMock('../../config/database') as {
  AppDataSource: { getRepository: jest.Mock };
};

const getVRConfig = vrController.getVRConfig as jest.Mock;
const updateVRConfig = vrController.updateVRConfig as jest.Mock;

describe('pushVRConfig persistPlatform', () => {
  const save = jest.fn(async (row: { config_json: string }) => row);

  beforeEach(() => {
    jest.clearAllMocks();
    save.mockClear();
    AppDataSource.getRepository.mockReturnValue({
      findOne: jest.fn(async () => ({ uuid: 'vr-a', config_json: '{"bgp":[]}' })),
      create: jest.fn((row: { uuid: string; config_json: string }) => row),
      save,
    });
    updateVRConfig.mockResolvedValue({ status: 200, headers: {}, data: { code: 200 } });
  });

  it('does not write config_json when persistPlatform is false', async () => {
    const merged = { bgp: [{ asn: 1 }], vrrp: [] };
    const result = await pushVRConfig({
      vrId: 'vr-a',
      domain: 'vrrp',
      preMergedConfig: merged,
      skipDriftCheck: true,
      persistPlatform: false,
    });
    expect(updateVRConfig).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    expect(result.mergedConfig).toEqual(merged);
  });

  it('writes config_json after the device accepts by default', async () => {
    await pushVRConfig({
      vrId: 'vr-a',
      domain: 'vrrp',
      preMergedConfig: { bgp: [{ asn: 1 }] },
      skipDriftCheck: true,
    });
    expect(updateVRConfig).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].config_json).toContain('"asn":1');
  });

  it('pushVRConfig(domain: srv6) writes only srv6 slice to config_json and keeps DB nat/acl clean', async () => {
    AppDataSource.getRepository.mockReturnValue({
      findOne: jest.fn(async () => ({
        uuid: 'vr-a',
        config_json: JSON.stringify({
          bgp: [{ asn: 65001, neighbor: [{ remote_ip: '2200::100', remote_as: 65002 }] }],
          acl: [{ acl_id: 10 }],
        }),
      })),
      create: jest.fn((row: { uuid: string; config_json: string }) => row),
      save,
    });
    getVRConfig.mockResolvedValue({
      data: {
        bgp: [{ asn: 65001 }],
        nat_address_group: [{ group_id: 9, range: ['10.0.0.0/24'], static_mapping: [] }],
        ipsec: [{ ID: 'stale-vpn' }],
      },
    });

    const result = await pushVRConfig({
      vrId: 'vr-a',
      domain: 'srv6',
    });

    expect(updateVRConfig).toHaveBeenCalledTimes(1);
    // 设备下发保留设备侧 nat_address_group / ipsec
    expect(result.mergedConfig.nat_address_group).toEqual([
      { group_id: 9, range: ['10.0.0.0/24'], static_mapping: [] },
    ]);
    // 回写平台库不得倒灌设备侧旧 nat_address_group / ipsec，且保留库中原有的 acl
    const savedConfig = JSON.parse(save.mock.calls[0][0].config_json) as Record<string, unknown>;
    expect(savedConfig.nat_address_group).toBeUndefined();
    expect(savedConfig.ipsec).toBeUndefined();
    expect(savedConfig.acl).toEqual([{ acl_id: 10 }]);
    expect(savedConfig.bgp).toEqual([
      { asn: 65001, neighbor: [{ remote_ip: '2200::100', remote_as: 65002 }] },
    ]);
  });
});
