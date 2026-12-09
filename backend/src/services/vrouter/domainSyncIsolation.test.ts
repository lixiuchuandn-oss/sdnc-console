import { VRConfig } from '../../entities/vRouter/VRConfig';
import { NATAddressGroup } from '../../entities/vRouter/NATAddressGroup';
import { ACLGroup } from '../../entities/vRouter/ACLGroup';
import { ACLGroupBinding } from '../../entities/vRouter/ACLGroupBinding';
import { syncNatToVRConfig } from './natSync';
import { syncACLToVRConfig } from '../../routes/sdn/aclGroups';
import { removeIpsecTunnelFromVr } from '../../routes/sdn/ipsec';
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

describe('domain sync & ipsec removal isolation (Phase 2)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('syncNatToVRConfig updates only nat_address_group and preserves srv6/vrrp/acl slices', async () => {
    let storedJson = JSON.stringify({
      bgp: [{ asn: 65001 }],
      vrrp: [{ group_id: 1 }],
      acl: [{ acl_id: 10 }],
    });

    const vrRepo = {
      findOne: jest.fn(async () => ({ uuid: 'vr-1', config_json: storedJson })),
      create: jest.fn((row: { uuid: string; config_json: string }) => row),
      save: jest.fn(async (row: { config_json: string }) => {
        storedJson = row.config_json;
        return row;
      }),
    };
    const natRepo = {
      find: jest.fn(async () => [
        {
          deviceGroupId: 2,
          range: ['20.0.0.1'],
          mappings: [
            {
              proto: 'tcp',
              inside: '10.0.0.2',
              localPort: 80,
              outside: '20.0.0.1',
              externalPort: 8080,
              vrf: '',
              twiceNat: '',
              createdAt: new Date(1000),
            },
          ],
        },
      ]),
    };

    AppDataSource.getRepository.mockImplementation((entity: unknown) => {
      if (entity === VRConfig) return vrRepo;
      if (entity === NATAddressGroup) return natRepo;
      throw new Error(`Unexpected repo request: ${String(entity)}`);
    });

    await syncNatToVRConfig('vr-1');
    const saved = JSON.parse(storedJson) as Record<string, unknown>;
    expect(saved.bgp).toEqual([{ asn: 65001 }]);
    expect(saved.vrrp).toEqual([{ group_id: 1 }]);
    expect(saved.acl).toEqual([{ acl_id: 10 }]);
    expect(saved.nat_address_group).toEqual([
      {
        group_id: 2,
        range: ['20.0.0.1'],
        static_mapping: [
          {
            proto: 'tcp',
            inside: '10.0.0.2',
            local_port: 80,
            outside: '20.0.0.1',
            external_port: 8080,
          },
        ],
      },
    ]);
  });

  it('syncACLToVRConfig updates only acl and preserves srv6/vrrp/nat slices', async () => {
    let storedJson = JSON.stringify({
      bgp: [{ asn: 65001 }],
      vrrp: [{ group_id: 1 }],
      nat_address_group: [{ group_id: 3 }],
    });

    const vrRepo = {
      findOne: jest.fn(async () => ({ uuid: 'vr-1', config_json: storedJson })),
      create: jest.fn((row: { uuid: string; config_json: string }) => row),
      save: jest.fn(async (row: { config_json: string }) => {
        storedJson = row.config_json;
        return row;
      }),
    };
    const bindingRepo = {
      find: jest.fn(async () => []),
    };
    const aclGroupRepo = {
      find: jest.fn(async () => [
        {
          id: 'g-1',
          aclId: 100,
          rules: [
            {
              priority: 10,
              action: 'permit',
              protocol: 'tcp',
              sourceIp: '10.0.0.0/24',
              sourcePort: 'any',
              destinationIp: 'any',
              destinationPort: '443',
            },
          ],
        },
      ]),
    };

    AppDataSource.getRepository.mockImplementation((entity: unknown) => {
      if (entity === VRConfig) return vrRepo;
      if (entity === ACLGroupBinding) return bindingRepo;
      if (entity === ACLGroup) return aclGroupRepo;
      throw new Error(`Unexpected repo request: ${String(entity)}`);
    });

    await syncACLToVRConfig('vr-1');
    const saved = JSON.parse(storedJson) as Record<string, unknown>;
    expect(saved.bgp).toEqual([{ asn: 65001 }]);
    expect(saved.vrrp).toEqual([{ group_id: 1 }]);
    expect(saved.nat_address_group).toEqual([{ group_id: 3 }]);
    expect(saved.acl).toEqual([
      {
        acl_id: 100,
        rule: [
          {
            rule_id: 10,
            match: 'permit',
            proto: 'TCP',
            source: '10.0.0.0/24',
            sport: 'any',
            destination: 'any',
            dport: '443',
          },
        ],
      },
    ]);
  });

  it('removeIpsecTunnelFromVr pushes only remaining ipsec with acknowledgeDrift and propagates failures', async () => {
    let storedJson = JSON.stringify({
      bgp: [{ asn: 65001 }],
      acl: [{ acl_id: 1 }],
      ipsec: [
        { ID: 'vpn-1', ike_remote_ip: '1.1.1.1' },
        { ID: 'vpn-2', ike_remote_ip: '2.2.2.2', 'nat-traversal': true },
      ],
    });

    const vrRepo = {
      findOne: jest.fn(async () => ({ uuid: 'vr-1', config_json: storedJson })),
      create: jest.fn((row: { uuid: string; config_json: string }) => row),
      save: jest.fn(async (row: { config_json: string }) => {
        storedJson = row.config_json;
        return row;
      }),
    };
    AppDataSource.getRepository.mockImplementation((entity: unknown) => {
      if (entity === VRConfig) return vrRepo;
      throw new Error(`Unexpected repo request: ${String(entity)}`);
    });

    getVRConfig.mockResolvedValue({
      data: {
        bgp: [{ asn: 65001 }],
        acl: [{ acl_id: 1 }],
        ipsec: [
          { ID: 'vpn-1', ike_remote_ip: '1.1.1.1' },
          { ID: 'vpn-2', ike_remote_ip: '2.2.2.2', 'nat-traversal': 'true' },
        ],
      },
    });
    updateVRConfig.mockResolvedValue({ status: 200, headers: {}, data: { code: 200 } });

    const res = await removeIpsecTunnelFromVr('vr-1', 'vpn-1');
    expect(res.changed).toBe(true);
    expect(updateVRConfig).toHaveBeenCalledTimes(1);
    const pushedPayload = updateVRConfig.mock.calls[0][1] as Record<string, unknown>;
    expect(pushedPayload.ipsec).toEqual([
      { ID: 'vpn-2', ike_remote_ip: '2.2.2.2', 'nat-traversal': 'true' },
    ]);
    expect(pushedPayload.bgp).toEqual([{ asn: 65001 }]);
    expect(pushedPayload.acl).toEqual([{ acl_id: 1 }]);

    const saved = JSON.parse(storedJson) as Record<string, unknown>;
    expect(saved.ipsec).toEqual([
      { ID: 'vpn-2', ike_remote_ip: '2.2.2.2', 'nat-traversal': 'true' },
    ]);

    // 设备端下发失败时必须抛错，不允许静默吞掉
    updateVRConfig.mockRejectedValueOnce(new Error('device timeout'));
    await expect(removeIpsecTunnelFromVr('vr-1', 'vpn-2')).rejects.toThrow('device timeout');
  });
});
