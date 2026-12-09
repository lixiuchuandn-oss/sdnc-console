import axios from 'axios';
import { ibrLocalWebClient, ibrLocalWebNorthRequest } from './ibrLocalWebClient';

jest.mock('axios', () => jest.fn());

const mockAxios = axios as unknown as jest.Mock;

describe('ibrLocalWebClient transport fallback and status timeout', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('does not retry legacy /api path on transport error or timeout', async () => {
    const err = Object.assign(new Error('timeout of 4000ms exceeded'), { code: 'ECONNABORTED' });
    mockAxios.mockRejectedValue(err);

    await expect(
      ibrLocalWebClient.status('10.23.5.204', { timeoutMs: 4000 }),
    ).rejects.toThrow('无法连接设备 local-web（10.23.5.204:3000）');

    expect(mockAxios).toHaveBeenCalledTimes(1);
    expect(mockAxios.mock.calls[0]?.[0]).toMatchObject({
      url: 'http://10.23.5.204:3000/api/north/v1/status',
      timeout: 4000,
    });
  });

  it('falls back to legacy /api path when /api/north/v1 returns 404 or SPA HTML', async () => {
    mockAxios
      .mockResolvedValueOnce({ status: 404, data: { error: 'Not Found' } })
      .mockResolvedValueOnce({ status: 200, data: { ok: true, from: 'legacy' } });

    const data = await ibrLocalWebNorthRequest<{ ok: boolean; from: string }>({
      managementIp: '10.23.5.201',
      path: '/status',
    });

    expect(data).toEqual({ ok: true, from: 'legacy' });
    expect(mockAxios).toHaveBeenCalledTimes(2);
    expect(mockAxios.mock.calls[0]?.[0]?.url).toBe('http://10.23.5.201:3000/api/north/v1/status');
    expect(mockAxios.mock.calls[1]?.[0]?.url).toBe('http://10.23.5.201:3000/api/status');
  });
});
