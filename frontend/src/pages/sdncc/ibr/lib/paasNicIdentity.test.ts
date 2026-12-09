import { fetchIbrDeviceStatus } from '../../../../services/ibrDeviceOpsApi';
import {
  attachPaasNicIdentityToVrRows,
  hasValidPaasNicIdentity,
  shouldProbePaasNicIdentity,
} from './paasNicIdentity';

jest.mock('../../../../services/ibrDeviceOpsApi', () => ({
  fetchIbrDeviceStatus: jest.fn(),
}));

const mockFetchStatus = fetchIbrDeviceStatus as jest.MockedFunction<typeof fetchIbrDeviceStatus>;

describe('paasNicIdentity probe skipping and timeout', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('identifies cached paasNicIdentity rows and skips probing them', () => {
    const cachedRow = {
      uuid: 'vr-cached',
      status: 'running',
      management_ip: '10.23.5.201',
      paasNicIdentity: {
        wan: { name: 'GigabitEthernet0/7/0', ipv4: '10.1.1.100/24', ipv6: '' },
        lan: { name: 'GigabitEthernet0/8/0', ipv4: '12.1.1.1/24', ipv6: '' },
      },
    };
    expect(hasValidPaasNicIdentity(cachedRow)).toBe(true);
    expect(shouldProbePaasNicIdentity(cachedRow)).toBe(false);
    expect(shouldProbePaasNicIdentity(cachedRow, true)).toBe(true);
  });

  it('skips stopped VRs and VRs without management_ip, probes online legacy VRs with short timeout', async () => {
    mockFetchStatus.mockResolvedValue({
      wan_pci: '0000:00:07.0',
      lan_pci: '0000:00:08.0',
      net_overview: {
        wan: { name: 'GigabitEthernet0/7/0', ip: '30.1.1.100/24' },
        lan: { name: 'GigabitEthernet0/8/0', ip: '32.1.1.1/24' },
      },
    });

    const rows = [
      {
        uuid: 'vr-cached',
        status: 'running',
        management_ip: '10.23.5.201',
        paasNicIdentity: {
          wan: { name: 'GigabitEthernet0/7/0', ipv4: '10.1.1.100/24', ipv6: '' },
          lan: { name: 'GigabitEthernet0/8/0', ipv4: '12.1.1.1/24', ipv6: '' },
        },
      },
      { uuid: 'vr-stopped', status: 'stopped', management_ip: '10.23.5.204' },
      { uuid: 'vr-no-mgmt', status: 'running' },
      { uuid: 'vr-legacy', status: 'running', management_ip: '10.23.5.203' },
    ];

    const out = await attachPaasNicIdentityToVrRows(rows, { timeoutMs: 4000 });

    expect(mockFetchStatus).toHaveBeenCalledTimes(1);
    expect(mockFetchStatus).toHaveBeenCalledWith('vr-legacy', { skipCache: true, timeoutMs: 4000 });
    expect(out[3]?.paasNicIdentity).toEqual({
      wan: { name: 'GigabitEthernet0/7/0', ipv4: '30.1.1.100/24', ipv6: '' },
      lan: { name: 'GigabitEthernet0/8/0', ipv4: '32.1.1.1/24', ipv6: '' },
    });
  });
});
