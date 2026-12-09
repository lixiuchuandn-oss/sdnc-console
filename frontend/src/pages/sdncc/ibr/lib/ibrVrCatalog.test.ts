import { apiRequest } from '../../../../services/api';
import { getVRRolesFromVr2, VR2_ROLES_BATCH_SIZE } from '../../../../services/virtualRouterApi';
import {
  buildIbrVrNameMap,
  buildIbrVrRolesMapFromVr2,
  ibrVrRowId,
  parseVrListFromTowerResponse,
} from './ibrVrCatalog';

jest.mock('../../../../services/api', () => ({
  apiRequest: jest.fn(),
  apiPost: jest.fn(),
}));

const mockApiRequest = apiRequest as jest.MockedFunction<typeof apiRequest>;

describe('ibrVrCatalog and getVRRolesFromVr2', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('parseVrListFromTowerResponse reads page', () => {
    const rows = parseVrListFromTowerResponse({ data: { page: [{ uuid: 'a', name: 'VR-A' }] } });
    expect(rows).toHaveLength(1);
    expect(ibrVrRowId(rows[0])).toBe('a');
  });

  it('buildIbrVrNameMap uses uuid and name', () => {
    const map = buildIbrVrNameMap([{ uuid: 'x', name: 'Edge' }]);
    expect(map).toEqual({ x: 'Edge' });
  });

  it('onlyMissing skips roles-vr2 when every VR already has cached role', async () => {
    const map = await buildIbrVrRolesMapFromVr2(
      [
        { uuid: 'u1', role: 'CE' },
        { uuid: 'u2', role: 'SPOKE_PE' },
      ],
      { onlyMissing: true },
    );

    expect(map).toEqual({ u1: 'CE', u2: 'SPOKE_PE' });
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it('onlyMissing queries roles-vr2 solely for rows missing role', async () => {
    mockApiRequest.mockResolvedValue({
      data: { roles: { u2: 'HUB_PE' } },
    });

    const map = await buildIbrVrRolesMapFromVr2(
      [{ uuid: 'u1', role: 'CE' }, { uuid: 'u2' }],
      { onlyMissing: true },
    );

    expect(mockApiRequest).toHaveBeenCalledTimes(1);
    expect(mockApiRequest.mock.calls[0]?.[0]).toBe('/api/vr-config/roles-vr2?uuids=u2');
    expect(map).toEqual({ u1: 'CE', u2: 'HUB_PE' });
  });

  it('getVRRolesFromVr2 chunks >50 UUIDs cleanly into <=50 batches', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `vr-${i + 1}`);
    mockApiRequest.mockImplementation(async (url: string) => {
      const q = decodeURIComponent(url.split('uuids=')[1] || '');
      const roles: Record<string, string> = {};
      for (const id of q.split(',').filter(Boolean)) {
        roles[id] = 'CE';
      }
      return { data: { roles } };
    });

    const merged = await getVRRolesFromVr2(ids);

    expect(VR2_ROLES_BATCH_SIZE).toBe(50);
    expect(mockApiRequest).toHaveBeenCalledTimes(3);
    expect(Object.keys(merged)).toHaveLength(120);
  });
});
