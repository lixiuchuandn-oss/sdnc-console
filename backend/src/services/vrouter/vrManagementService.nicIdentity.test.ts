import { savePaasNicIdentityForVr, vrManagementService } from './vrManagementService';

jest.mock('../../config/database', () => ({
  AppDataSource: {
    getRepository: jest.fn(),
  },
}));

const { AppDataSource } = jest.requireMock('../../config/database') as {
  AppDataSource: { getRepository: jest.Mock };
};

describe('vrManagementService nic_identity persistence', () => {
  const vrConfigRows = new Map<string, Record<string, unknown>>();
  const cacheDeviceRows = new Map<string, Record<string, unknown>>();

  const vrConfigRepo = {
    findOne: jest.fn(async ({ where: { uuid } }: { where: { uuid: string } }) => {
      return vrConfigRows.get(uuid) ?? null;
    }),
    create: jest.fn((row: Record<string, unknown>) => ({ ...row })),
    save: jest.fn(async (row: Record<string, unknown>) => {
      const now = new Date('2026-12-09T06:00:00.000Z');
      const saved = { ...row, updated_at: now };
      vrConfigRows.set(String(row.uuid), saved);
      Object.assign(row, saved);
      return saved;
    }),
  };

  const cacheDeviceRepo = {
    findOne: jest.fn(async ({ where: { uuid } }: { where: { uuid: string } }) => {
      return cacheDeviceRows.get(uuid) ?? null;
    }),
    create: jest.fn((row: Record<string, unknown>) => ({ ...row })),
    save: jest.fn(async (row: Record<string, unknown>) => {
      cacheDeviceRows.set(String(row.uuid), { ...row });
      return row;
    }),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    vrConfigRows.clear();
    cacheDeviceRows.clear();
    AppDataSource.getRepository.mockImplementation((entity: { name?: string }) => {
      if (entity?.name === 'VRCacheDevice') return cacheDeviceRepo;
      return vrConfigRepo;
    });
  });

  it('persists nic_identity and mirrors it into VRCacheDevice', async () => {
    const res = await vrManagementService.reportManagementIp({
      vr_uuid: 'vr-1',
      management_ip: '10.23.5.201',
      nic_identity: {
        wan: { name: 'GigabitEthernet0/7/0', ipv4: '10.1.1.100/24', ipv6: '2100::100/64' },
        lan: { name: 'GigabitEthernet0/8/0', ipv4: '12.1.1.1/24', ipv6: '' },
        wan_pci: '0000:00:07.0',
        lan_pci: '0000:00:08.0',
      },
    });

    expect(res.paas_nic_identity_updated).toBe(true);
    const saved = vrConfigRows.get('vr-1');
    expect(saved?.managementIp).toBe('10.23.5.201');
    expect(JSON.parse(String(saved?.paasNicIdentityJson))).toMatchObject({
      wan: { name: 'GigabitEthernet0/7/0', ipv4: '10.1.1.100/24', ipv6: '2100::100/64' },
      lan: { name: 'GigabitEthernet0/8/0', ipv4: '12.1.1.1/24', ipv6: '' },
    });

    const mirrored = cacheDeviceRows.get('vr-1');
    expect(mirrored).toBeDefined();
    expect(JSON.parse(String(mirrored?.data)).paasNicIdentityJson).toBe(saved?.paasNicIdentityJson);
  });

  it('preserves existing paasNicIdentityJson when legacy report omits nic_identity', async () => {
    const existingJson = JSON.stringify({
      wan: { name: 'GigabitEthernet0/7/0', ipv4: '10.1.1.100/24', ipv6: '' },
      lan: { name: 'GigabitEthernet0/8/0', ipv4: '12.1.1.1/24', ipv6: '' },
    });
    vrConfigRows.set('vr-legacy', {
      uuid: 'vr-legacy',
      config_json: '{}',
      managementIp: '10.23.5.201',
      paasNicIdentityJson: existingJson,
    });

    const res = await vrManagementService.reportManagementIp({
      vr_uuid: 'vr-legacy',
      management_ip: '10.23.5.202',
    });

    expect(res.paas_nic_identity_updated).toBe(false);
    expect(vrConfigRows.get('vr-legacy')?.paasNicIdentityJson).toBe(existingJson);
  });

  it('backfills via savePaasNicIdentityForVr and avoids duplicate saves when unchanged', async () => {
    vrConfigRows.set('vr-2', {
      uuid: 'vr-2',
      config_json: '{}',
      managementIp: '10.23.5.205',
    });

    const statusPayload = {
      wan_pci: '0000:00:07.0',
      lan_pci: '0000:00:08.0',
      net_overview: {
        wan: { name: 'GigabitEthernet0/7/0', ip: '50.1.1.100/24 2500::1/64' },
        lan: { name: 'GigabitEthernet0/8/0', ip: '192.168.1.1/24' },
      },
    };

    const first = await savePaasNicIdentityForVr('vr-2', statusPayload);
    expect(first).toBe(true);
    expect(vrConfigRepo.save).toHaveBeenCalledTimes(1);

    const second = await savePaasNicIdentityForVr('vr-2', statusPayload);
    expect(second).toBe(false);
    expect(vrConfigRepo.save).toHaveBeenCalledTimes(1);
  });
});
