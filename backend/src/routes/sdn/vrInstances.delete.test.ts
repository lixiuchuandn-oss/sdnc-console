import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { vrInstancesRoutes } from './vrInstances';
import { VrInstanceDeleteError, deleteVrInstance } from '../../services/vrouter/vrInstanceDeleteService';
import { logOperation } from '../../utils/audit';

jest.mock('../../config/database', () => ({
  AppDataSource: { getRepository: jest.fn() },
}));

jest.mock('../../services/vrouter/vrInstanceDeleteService', () => {
  const actual = jest.requireActual('../../services/vrouter/vrInstanceDeleteService');
  return {
    ...actual,
    deleteVrInstance: jest.fn(),
  };
});

jest.mock('../../utils/audit', () => ({
  logOperation: jest.fn(async () => undefined),
}));

const deleteMock = deleteVrInstance as jest.MockedFunction<typeof deleteVrInstance>;
const auditMock = logOperation as jest.MockedFunction<typeof logOperation>;

async function callDelete(uuid: string, body: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { user?: { role: string; username: string } }).user = {
      role: 'super_admin',
      username: 'admin',
    };
    next();
  });
  app.use('/api/vr-instances', vrInstancesRoutes);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/vr-instances/${encodeURIComponent(uuid)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json };
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('DELETE /api/vr-instances/:uuid offline audit', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('logs audit with thresholdMinutes and offlineReason on forceOfflineRemove success', async () => {
    deleteMock.mockResolvedValue({
      uuid: 'u-old',
      deviceReverted: false,
      registrationFinishCleared: false,
      deviceIdentityCleared: false,
      offlineReason: 'quiet_timeout',
      deviceIdentityCheck: 'unreachable',
      vr3UpdateDate: '2026-12-04T11:00:00Z',
      quietMinutes: 45,
      thresholdMinutes: 30,
    });

    const resp = await callDelete('u-old', { forceOfflineRemove: true });
    expect(resp.status).toBe(200);
    expect(deleteMock).toHaveBeenCalledWith('u-old', {
      acknowledgeDrift: false,
      forceOfflineRemove: true,
    });
    expect(auditMock).toHaveBeenCalledTimes(1);
    const [, action, detailsRaw, success, resourceType, resourceId] = auditMock.mock.calls[0];
    expect(action).toBe('IBR Offline Instance Removed');
    expect(success).toBe(true);
    expect(resourceType).toBe('vr_instance');
    expect(resourceId).toBe('u-old');
    expect(JSON.parse(detailsRaw)).toMatchObject({
      uuid: 'u-old',
      offlineReason: 'quiet_timeout',
      deviceIdentityCheck: 'unreachable',
      vr3UpdateDate: '2026-12-04T11:00:00Z',
      quietMinutes: 45,
      thresholdMinutes: 30,
      forceOfflineRemove: true,
    });
  });

  it('logs failure audit when forceOfflineRemove is rejected with 409 not_offline_removable', async () => {
    deleteMock.mockRejectedValue(
      new VrInstanceDeleteError('实例状态已变化，请刷新后重试。', {
        statusCode: 409,
        reason: 'not_offline_removable',
        offlineVerdict: {
          removable: false,
          reason: null,
          deviceIdentityCheck: 'same_identity_alive',
          quietMinutes: 40,
          targetCreateDate: null,
          vr3UpdateDate: '2026-12-04T11:20:00Z',
          thresholdMinutes: 30,
        },
      }),
    );

    const resp = await callDelete('u-old', { forceOfflineRemove: true });
    expect(resp.status).toBe(409);
    expect(resp.json.reason).toBe('not_offline_removable');
    expect(auditMock).toHaveBeenCalledTimes(1);
    const [, action, detailsRaw, success] = auditMock.mock.calls[0];
    expect(action).toBe('IBR Offline Instance Remove Rejected');
    expect(success).toBe(false);
    expect(JSON.parse(detailsRaw)).toMatchObject({
      uuid: 'u-old',
      reason: 'not_offline_removable',
      deviceIdentityCheck: 'same_identity_alive',
      thresholdMinutes: 30,
      forceOfflineRemove: true,
    });
  });
});
