import fs from 'fs';
import path from 'path';
import {
  fetchAllVR1RowsFromCsm,
  fetchAllVR3RowsFromCsm,
  getVR2QueryResult,
  unregisterVrFromCsm,
  vrController,
} from './vrController';
import { ibrLocalWebClient } from './ibrLocalWebClient';
import { listVrInstanceBinders } from './vrInstanceBinders';
import {
  deleteVrInstance,
  detectOfflineRemovableInstance,
  getOfflineRemoveThresholdMinutes,
  normalizeIsoOffset,
  parseMongoObjectIdMs,
  parseVrTimestampMs,
  previewVrInstanceDelete,
} from './vrInstanceDeleteService';
import * as systemSettings from '../../config/systemSettings';

jest.mock('../../config/database', () => ({
  AppDataSource: {
    getRepository: jest.fn(),
  },
}));

jest.mock('./vrInstanceBinders', () => ({
  listVrInstanceBinders: jest.fn(),
}));

jest.mock('./vrController', () => ({
  fetchAllVR1RowsFromCsm: jest.fn(),
  fetchAllVR3RowsFromCsm: jest.fn(),
  getVR2QueryResult: jest.fn(),
  unregisterVrFromCsm: jest.fn(),
  vrController: {
    updateVRConfig: jest.fn(),
  },
}));

jest.mock('./ibrLocalWebClient', () => ({
  ibrLocalWebClient: {
    getRegistrationIdentityStatus: jest.fn(),
    resetRegistrationIdentity: jest.fn(),
    clearRegistrationFinish: jest.fn(),
  },
}));

const { AppDataSource } = jest.requireMock('../../config/database') as {
  AppDataSource: { getRepository: jest.Mock };
};

const listBinders = listVrInstanceBinders as jest.MockedFunction<typeof listVrInstanceBinders>;
const fetchLiveVr1 = fetchAllVR1RowsFromCsm as jest.MockedFunction<typeof fetchAllVR1RowsFromCsm>;
const fetchLiveVr3 = fetchAllVR3RowsFromCsm as jest.MockedFunction<typeof fetchAllVR3RowsFromCsm>;
const getVR2 = getVR2QueryResult as jest.MockedFunction<typeof getVR2QueryResult>;
const unregister = unregisterVrFromCsm as jest.MockedFunction<typeof unregisterVrFromCsm>;
const updateVRConfig = vrController.updateVRConfig as jest.MockedFunction<typeof vrController.updateVRConfig>;
const getDeviceIdentity = ibrLocalWebClient.getRegistrationIdentityStatus as jest.MockedFunction<
  typeof ibrLocalWebClient.getRegistrationIdentityStatus
>;
const resetDeviceIdentityMock = ibrLocalWebClient.resetRegistrationIdentity as jest.MockedFunction<
  typeof ibrLocalWebClient.resetRegistrationIdentity
>;

const SNAPSHOT = { interfaces: [{ name: 'ge0' }] };
const SNAPSHOT_JSON = JSON.stringify(SNAPSHOT);

const okVr2 = (config: unknown) => ({
  config,
  csmBizError: null,
  transportError: null,
  csm_http_body_raw: config,
});

const missingVr2 = () => ({
  config: null,
  csmBizError: { code: 5012, msg: '没有此VR配置' },
  transportError: null,
  csm_http_body_raw: null,
});

const unreadVr2 = (transportError: string) => ({
  config: null,
  csmBizError: null,
  transportError,
  csm_http_body_raw: null,
});

describe('deleteVrInstance', () => {
  const deletes: string[] = [];
  const findOne = jest.fn();
  const del = jest.fn(async () => {
    deletes.push('x');
    return { affected: 1 };
  });

  beforeEach(() => {
    jest.clearAllMocks();
    deletes.length = 0;
    listBinders.mockResolvedValue([]);
    findOne.mockResolvedValue(null);
    AppDataSource.getRepository.mockReturnValue({
      findOne,
      find: jest.fn(async () => []),
      delete: del,
    });
    unregister.mockResolvedValue('ok');
    updateVRConfig.mockResolvedValue({ status: 200, headers: {}, data: { code: 200 } });
    fetchLiveVr1.mockResolvedValue({ rows: [], bizError: null, pagesFetched: 1 });
    fetchLiveVr3.mockResolvedValue({ rows: [], bizError: null, pagesFetched: 1 });
    resetDeviceIdentityMock.mockResolvedValue({ ok: true, identity_cleared: true, finish_cleared: true });
  });

  it('409s on binders and does not unregister', async () => {
    listBinders.mockResolvedValue([
      { type: 'srv6', id: 't1', name: 'tun-a', href: '/admin/interconnect/srv6' },
    ]);
    await expect(deleteVrInstance('vr-a')).rejects.toMatchObject({ reason: 'binders', statusCode: 409 });
    expect(unregister).not.toHaveBeenCalled();
    expect(updateVRConfig).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('unregisters a never-configured instance when VR2 is missing (CSM 5012)', async () => {
    getVR2.mockResolvedValue(missingVr2() as Awaited<ReturnType<typeof getVR2QueryResult>>);
    const result = await deleteVrInstance('vr-a');
    expect(result.deviceReverted).toBe(false);
    expect(updateVRConfig).not.toHaveBeenCalled();
    expect(unregister).toHaveBeenCalledWith('vr-a');
    expect(del).toHaveBeenCalled();
  });

  it('unregisters a never-configured instance when VR2 is missing (HTTP-style 404)', async () => {
    getVR2.mockResolvedValue({
      config: null,
      csmBizError: { code: 404, msg: 'not found' },
      transportError: null,
      csm_http_body_raw: null,
    } as Awaited<ReturnType<typeof getVR2QueryResult>>);
    const result = await deleteVrInstance('vr-a');
    expect(result.deviceReverted).toBe(false);
    expect(unregister).toHaveBeenCalledWith('vr-a');
  });

  it('unregisters a never-configured instance when VR2 is identity-only', async () => {
    getVR2.mockResolvedValue(
      okVr2({ uuid: 'vr-a', name: 'box', report_config_status: 'applied' }) as Awaited<
        ReturnType<typeof getVR2QueryResult>
      >,
    );
    const result = await deleteVrInstance('vr-a');
    expect(result.deviceReverted).toBe(false);
    expect(updateVRConfig).not.toHaveBeenCalled();
    expect(unregister).toHaveBeenCalledWith('vr-a');
  });

  it('409s leftover instances that have a platform role but no snapshot', async () => {
    findOne.mockResolvedValue({ uuid: 'vr-a', role: 'CE', rolePreSnapshot: null });
    await expect(deleteVrInstance('vr-a')).rejects.toMatchObject({
      reason: 'no_snapshot',
      statusCode: 409,
    });
    expect(getVR2).not.toHaveBeenCalled();
    expect(updateVRConfig).not.toHaveBeenCalled();
    expect(unregister).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('409s leftover instances whose VR2 already has business config', async () => {
    getVR2.mockResolvedValue(
      okVr2({ uuid: 'vr-a', interfaces: [{ name: 'ge0' }] }) as Awaited<
        ReturnType<typeof getVR2QueryResult>
      >,
    );
    await expect(deleteVrInstance('vr-a')).rejects.toMatchObject({
      reason: 'no_snapshot',
      statusCode: 409,
    });
    expect(unregister).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('409s leftover instances whose VR2 already has a role', async () => {
    getVR2.mockResolvedValue(
      okVr2({ uuid: 'vr-a', role: 'CE' }) as Awaited<ReturnType<typeof getVR2QueryResult>>,
    );
    await expect(deleteVrInstance('vr-a')).rejects.toMatchObject({
      reason: 'no_snapshot',
      statusCode: 409,
    });
    expect(unregister).not.toHaveBeenCalled();
  });

  it('503s when VR2 is unreadable for a never-roled instance', async () => {
    getVR2.mockResolvedValue(unreadVr2('ECONNREFUSED') as Awaited<ReturnType<typeof getVR2QueryResult>>);
    await expect(deleteVrInstance('vr-a')).rejects.toMatchObject({
      reason: 'device_read',
      statusCode: 503,
    });
    expect(unregister).not.toHaveBeenCalled();
  });

  it('503s when VR2 returns a non-missing business error instead of treating it as empty', async () => {
    getVR2.mockResolvedValue({
      config: null,
      csmBizError: { code: 500, msg: 'internal' },
      transportError: null,
      csm_http_body_raw: null,
    } as Awaited<ReturnType<typeof getVR2QueryResult>>);
    await expect(deleteVrInstance('vr-a')).rejects.toMatchObject({
      reason: 'device_read',
      statusCode: 503,
    });
    expect(unregister).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('does not unregister when CSM unregister throws', async () => {
    findOne.mockResolvedValue({ uuid: 'vr-a', rolePreSnapshot: SNAPSHOT_JSON });
    getVR2.mockResolvedValue(okVr2({ ...SNAPSHOT, report_config_status: 'applied' }) as Awaited<
      ReturnType<typeof getVR2QueryResult>
    >);
    unregister.mockRejectedValue(new Error('csm down'));
    await expect(
      deleteVrInstance('vr-a', { appliedTimeoutMs: 50, pollMs: 1, sleep: async () => undefined }),
    ).rejects.toMatchObject({ statusCode: 502 });
    expect(del).not.toHaveBeenCalled();
  });

  it('still cleans sqlite when CSM already 404', async () => {
    findOne.mockResolvedValue({ uuid: 'vr-a', rolePreSnapshot: SNAPSHOT_JSON });
    getVR2.mockResolvedValue(okVr2({ ...SNAPSHOT, report_config_status: 'applied' }) as Awaited<
      ReturnType<typeof getVR2QueryResult>
    >);
    unregister.mockResolvedValue('already_gone');
    const result = await deleteVrInstance('vr-a', {
      appliedTimeoutMs: 50,
      pollMs: 1,
      sleep: async () => undefined,
    });
    expect(result.alreadyGone).toBe(true);
    expect(del).toHaveBeenCalled();
  });

  it('POST snapshot then waits for applied before unregister', async () => {
    findOne.mockResolvedValue({ uuid: 'vr-a', rolePreSnapshot: SNAPSHOT_JSON, config_json: '{"role":"CE"}' });
    getVR2
      .mockResolvedValueOnce(okVr2({ role: 'CE', vrrp: [{ vrid: 1 }], report_config_status: 'pending' }) as Awaited<
        ReturnType<typeof getVR2QueryResult>
      >)
      .mockResolvedValueOnce(okVr2({ ...SNAPSHOT, report_config_status: 'applied' }) as Awaited<
        ReturnType<typeof getVR2QueryResult>
      >);

    const result = await deleteVrInstance('vr-a', {
      acknowledgeDrift: true,
      appliedTimeoutMs: 50,
      pollMs: 1,
      sleep: async () => undefined,
    });
    expect(updateVRConfig).toHaveBeenCalledTimes(1);
    expect(updateVRConfig.mock.calls[0][1]).toMatchObject(SNAPSHOT);
    expect(JSON.stringify(updateVRConfig.mock.calls[0][1])).not.toContain('srv6Baseline');
    expect((updateVRConfig.mock.calls[0][1] as { report_config_status?: string }).report_config_status).toBeUndefined();
    expect(result.deviceReverted).toBe(true);
    expect(unregister).toHaveBeenCalled();
  });

  it('restores a captured empty pre-role snapshot before unregister', async () => {
    findOne.mockResolvedValue({
      uuid: 'vr-a',
      role: 'CE',
      rolePreSnapshot: '{"uuid":"vr-a"}',
      config_json: '{"role":"CE"}',
    });
    getVR2
      .mockResolvedValueOnce(okVr2({ uuid: 'vr-a', role: 'CE' }) as Awaited<
        ReturnType<typeof getVR2QueryResult>
      >)
      .mockResolvedValue(
        okVr2({ uuid: 'vr-a', report_config_status: 'applied' }) as Awaited<
          ReturnType<typeof getVR2QueryResult>
        >,
      );

    const result = await deleteVrInstance('vr-a', {
      acknowledgeDrift: true,
      appliedTimeoutMs: 50,
      pollMs: 1,
      sleep: async () => undefined,
    });

    expect(updateVRConfig).toHaveBeenCalledWith('vr-a', { uuid: 'vr-a' });
    expect(result.deviceReverted).toBe(true);
    expect(unregister).toHaveBeenCalledWith('vr-a');
  });

  it('does not POST again when VR2 already equals snapshot; still waits for applied', async () => {
    findOne.mockResolvedValue({ uuid: 'vr-a', rolePreSnapshot: SNAPSHOT_JSON });
    getVR2
      .mockResolvedValueOnce(okVr2({ ...SNAPSHOT, report_config_status: 'pending' }) as Awaited<
        ReturnType<typeof getVR2QueryResult>
      >)
      .mockResolvedValue(okVr2({ ...SNAPSHOT, report_config_status: 'applied' }) as Awaited<
        ReturnType<typeof getVR2QueryResult>
      >);

    await deleteVrInstance('vr-a', { appliedTimeoutMs: 50, pollMs: 1, sleep: async () => undefined });
    expect(updateVRConfig).not.toHaveBeenCalled();
    expect(unregister).toHaveBeenCalled();
  });

  it('does not treat a stale applied status on the old config as done', async () => {
    findOne.mockResolvedValue({ uuid: 'vr-a', rolePreSnapshot: SNAPSHOT_JSON });
    getVR2
      .mockResolvedValueOnce(
        okVr2({ role: 'CE', report_config_status: 'applied' }) as Awaited<ReturnType<typeof getVR2QueryResult>>,
      )
      .mockResolvedValueOnce(
        okVr2({ role: 'CE', report_config_status: 'applied' }) as Awaited<ReturnType<typeof getVR2QueryResult>>,
      )
      .mockResolvedValue(
        okVr2({ ...SNAPSHOT, report_config_status: 'applied' }) as Awaited<ReturnType<typeof getVR2QueryResult>>,
      );

    const result = await deleteVrInstance('vr-a', {
      acknowledgeDrift: true,
      appliedTimeoutMs: 50,
      pollMs: 1,
      sleep: async () => undefined,
    });
    expect(updateVRConfig).toHaveBeenCalledTimes(1);
    expect(result.deviceReverted).toBe(true);
    expect(getVR2.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('clears device finish after unregister when management IP is known', async () => {
    findOne.mockResolvedValue({
      uuid: 'vr-a',
      rolePreSnapshot: SNAPSHOT_JSON,
      managementIp: '10.1.1.1',
    });
    getVR2.mockResolvedValue(
      okVr2({ ...SNAPSHOT, report_config_status: 'applied' }) as Awaited<ReturnType<typeof getVR2QueryResult>>,
    );
    const clearDeviceRegistration = jest.fn(async () => undefined);
    const result = await deleteVrInstance('vr-a', {
      appliedTimeoutMs: 50,
      pollMs: 1,
      sleep: async () => undefined,
      clearDeviceRegistration,
    });
    expect(clearDeviceRegistration).toHaveBeenCalledWith({ uuid: 'vr-a', managementIp: '10.1.1.1' });
    expect(unregister.mock.invocationCallOrder[0]).toBeLessThan(clearDeviceRegistration.mock.invocationCallOrder[0]);
    expect(Math.max(...del.mock.invocationCallOrder)).toBeLessThan(
      clearDeviceRegistration.mock.invocationCallOrder[0],
    );
    expect(result.registrationFinishCleared).toBe(true);
    expect(result.registrationClearError).toBeUndefined();
    expect(del).toHaveBeenCalled();
  });

  it('calls resetRegistrationIdentity via default client when management IP is known', async () => {
    findOne.mockResolvedValue({
      uuid: 'vr-a',
      rolePreSnapshot: SNAPSHOT_JSON,
      managementIp: '10.1.1.9',
    });
    getVR2.mockResolvedValue(
      okVr2({ ...SNAPSHOT, report_config_status: 'applied' }) as Awaited<ReturnType<typeof getVR2QueryResult>>,
    );
    const result = await deleteVrInstance('vr-a', {
      appliedTimeoutMs: 50,
      pollMs: 1,
      sleep: async () => undefined,
    });
    expect(resetDeviceIdentityMock).toHaveBeenCalledWith('10.1.1.9', 'vr-a');
    expect(result.deviceIdentityCleared).toBe(true);
    expect(result.registrationFinishCleared).toBe(true);
  });

  it('still deletes the platform row when finish writeback fails', async () => {
    findOne.mockResolvedValue({
      uuid: 'vr-a',
      rolePreSnapshot: SNAPSHOT_JSON,
      managementIp: '10.1.1.1',
    });
    getVR2.mockResolvedValue(
      okVr2({ ...SNAPSHOT, report_config_status: 'applied' }) as Awaited<ReturnType<typeof getVR2QueryResult>>,
    );
    const result = await deleteVrInstance('vr-a', {
      appliedTimeoutMs: 50,
      pollMs: 1,
      sleep: async () => undefined,
      clearDeviceRegistration: async () => {
        throw new Error('device down');
      },
    });
    expect(result.registrationFinishCleared).toBe(false);
    expect(result.registrationClearError).toMatch(/device down/);
    expect(unregister).toHaveBeenCalled();
    expect(del).toHaveBeenCalled();
  });

  it('treats device ok:false as a writeback failure and still deletes the platform row', async () => {
    findOne.mockResolvedValue({
      uuid: 'vr-a',
      rolePreSnapshot: SNAPSHOT_JSON,
      managementIp: '10.1.1.1',
    });
    getVR2.mockResolvedValue(
      okVr2({ ...SNAPSHOT, report_config_status: 'applied' }) as Awaited<ReturnType<typeof getVR2QueryResult>>,
    );
    const result = await deleteVrInstance('vr-a', {
      appliedTimeoutMs: 50,
      pollMs: 1,
      sleep: async () => undefined,
      clearDeviceRegistration: async () => ({ ok: false, error: 'uuid mismatch' }),
    });
    expect(result.registrationFinishCleared).toBe(false);
    expect(result.registrationClearError).toMatch(/uuid mismatch/);
    expect(del).toHaveBeenCalled();
  });

  it('does not unregister when applied never arrives', async () => {
    findOne.mockResolvedValue({ uuid: 'vr-a', rolePreSnapshot: SNAPSHOT_JSON });
    getVR2.mockResolvedValue(okVr2({ ...SNAPSHOT, report_config_status: 'pending' }) as Awaited<
      ReturnType<typeof getVR2QueryResult>
    >);
    await expect(
      deleteVrInstance('vr-a', { appliedTimeoutMs: 5, pollMs: 5, sleep: async () => undefined }),
    ).rejects.toMatchObject({ reason: 'not_applied' });
    expect(unregister).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('409s on drift when not acknowledged and does not POST', async () => {
    findOne.mockResolvedValue({ uuid: 'vr-a', rolePreSnapshot: SNAPSHOT_JSON });
    getVR2.mockResolvedValue(okVr2({ role: 'CE', vrrp: [{ vrid: 9 }] }) as Awaited<
      ReturnType<typeof getVR2QueryResult>
    >);
    await expect(deleteVrInstance('vr-a')).rejects.toMatchObject({ reason: 'drift' });
    expect(updateVRConfig).not.toHaveBeenCalled();
    expect(unregister).not.toHaveBeenCalled();
  });

  it('does not import pushVRConfig', () => {
    const src = fs.readFileSync(path.join(__dirname, 'vrInstanceDeleteService.ts'), 'utf8');
    expect(src).not.toMatch(/pushVRConfig/);
  });

  it('requires ack when VR2 is unreadable instead of posting blindly', async () => {
    findOne.mockResolvedValue({ uuid: 'vr-a', rolePreSnapshot: SNAPSHOT_JSON });
    getVR2.mockResolvedValue(okVr2(null) as Awaited<ReturnType<typeof getVR2QueryResult>>);
    await expect(deleteVrInstance('vr-a')).rejects.toMatchObject({ reason: 'drift' });
    expect(updateVRConfig).not.toHaveBeenCalled();
    expect(unregister).not.toHaveBeenCalled();
  });
});

describe('previewVrInstanceDelete', () => {
  const findOne = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    listBinders.mockResolvedValue([]);
    findOne.mockResolvedValue(null);
    fetchLiveVr1.mockResolvedValue({ rows: [], bizError: null, pagesFetched: 1 });
    fetchLiveVr3.mockResolvedValue({ rows: [], bizError: null, pagesFetched: 1 });
    AppDataSource.getRepository.mockReturnValue({ findOne, find: jest.fn(async () => []), delete: jest.fn() });
  });

  it('reports vrrp drift against the role-pre snapshot', async () => {
    findOne.mockResolvedValue({ uuid: 'vr-a', rolePreSnapshot: SNAPSHOT_JSON });
    getVR2.mockResolvedValue(
      okVr2({ interfaces: [{ name: 'ge0' }], vrrp: [{ vrid: 9 }] }) as Awaited<
        ReturnType<typeof getVR2QueryResult>
      >,
    );
    const preview = await previewVrInstanceDelete('vr-a');
    expect(preview.hasSnapshot).toBe(true);
    expect(preview.neverConfigured).toBe(false);
    expect(preview.conflicts.length).toBeGreaterThan(0);
    expect(preview.conflicts[0].message).toMatch(/vrrp/i);
  });

  it('marks neverConfigured when there is no snapshot and VR2 is empty', async () => {
    getVR2.mockResolvedValue(missingVr2() as Awaited<ReturnType<typeof getVR2QueryResult>>);
    const preview = await previewVrInstanceDelete('vr-a');
    expect(preview.hasSnapshot).toBe(false);
    expect(preview.neverConfigured).toBe(true);
    expect(preview.binders).toEqual([]);
  });

  it('does not mark neverConfigured when platform already has a role', async () => {
    findOne.mockResolvedValue({ uuid: 'vr-a', role: 'PE', rolePreSnapshot: null });
    const preview = await previewVrInstanceDelete('vr-a');
    expect(preview.hasSnapshot).toBe(false);
    expect(preview.neverConfigured).toBe(false);
    expect(getVR2).not.toHaveBeenCalled();
  });
});

describe('offline instance removal (docs/ibr-orphan-instance-removal.md)', () => {
  const NOW = Date.parse('2026-12-04T12:00:00Z');
  const minutesAgo = (m: number) => NOW - m * 60_000;

  const OLD = 'old-uuid';
  const NEW = 'new-uuid';
  // Mongo ObjectId 前 8 位代表 2026-12-03T08:50:05Z 附近的秒级时间戳
  const OBJECT_ID_OLD = `${Math.floor(Date.parse('2026-12-03T08:50:05Z') / 1000)
    .toString(16)
    .padStart(8, '0')}aabbccdd11223344`;

  const vr1Row = (opts: {
    uuid?: string;
    id?: string;
    health?: string;
    createDate?: unknown;
    managementIp?: string;
  }) => ({
    uuid: opts.uuid ?? OLD,
    id: opts.id ?? OBJECT_ID_OLD,
    name: 'vr-CE1',
    health_status: opts.health ?? 'stopped',
    ...(opts.createDate !== undefined ? { createDate: opts.createDate } : {}),
    ...(opts.managementIp !== undefined ? { management_ip: opts.managementIp } : {}),
  });

  const vr3Row = (opts: { uuid?: string; updateDate?: unknown }) => ({
    uuid: opts.uuid ?? OLD,
    ...(opts.updateDate !== undefined ? { updateDate: opts.updateDate } : {}),
  });

  const sleep = async () => undefined;
  const configFindOne = jest.fn();
  const deviceFindOne = jest.fn();
  const del = jest.fn(async () => ({ affected: 1 }));

  const useRepos = () => {
    AppDataSource.getRepository.mockImplementation((entity: { name?: string }) => {
      const name = entity?.name ?? '';
      if (name === 'VRConfig') return { findOne: configFindOne, delete: del, find: jest.fn(async () => []) };
      if (name === 'VRCacheDevice') return { findOne: deviceFindOne, delete: del, find: jest.fn(async () => []) };
      return { find: jest.fn(async () => []), findOne: jest.fn(), delete: del };
    });
  };

  beforeEach(() => {
    jest.clearAllMocks();
    listBinders.mockResolvedValue([]);
    configFindOne.mockResolvedValue({
      uuid: OLD,
      role: 'CE',
      managementIp: '10.23.5.101',
      rolePreSnapshot: `{"uuid":"${OLD}"}`,
    });
    deviceFindOne.mockResolvedValue(null);
    unregister.mockResolvedValue('ok');
    getVR2.mockResolvedValue(missingVr2() as Awaited<ReturnType<typeof getVR2QueryResult>>);
    resetDeviceIdentityMock.mockResolvedValue({ ok: true, identity_cleared: true, finish_cleared: true });
    useRepos();
  });

  it('0-wait identity_replaced: allows removal immediately when device uuid is empty or replaced, without VR2 or device writeback', async () => {
    for (const deviceUuid of ['', NEW]) {
      jest.clearAllMocks();
      listBinders.mockResolvedValue([]);
      configFindOne.mockResolvedValue({
        uuid: OLD,
        role: 'CE',
        managementIp: '10.23.5.101',
        rolePreSnapshot: `{"uuid":"${OLD}"}`,
      });
      unregister.mockResolvedValue('ok');
      fetchLiveVr1.mockResolvedValue({
        rows: [vr1Row({ uuid: OLD, health: 'stopped' })],
        bizError: null,
        pagesFetched: 1,
      });
      fetchLiveVr3.mockResolvedValue({
        rows: [vr3Row({ uuid: OLD, updateDate: { $date: minutesAgo(2) } })],
        bizError: null,
        pagesFetched: 1,
      });
      getDeviceIdentity.mockResolvedValue({
        ok: true,
        uuid: deviceUuid,
        name: 'vr-CE1',
        registration_status: deviceUuid ? 'ONLINE' : 'OFFLINE',
      });

      const resetDeviceIdentity = jest.fn(async () => undefined);
      const result = await deleteVrInstance(OLD, {
        forceOfflineRemove: true,
        offlineNow: () => NOW,
        resetDeviceIdentity,
      });

      expect(result.offlineReason).toBe('identity_replaced');
      expect(result.deviceIdentityCheck).toBe('replaced');
      expect(result.deviceReverted).toBe(false);
      expect(result.deviceIdentityCleared).toBe(false);
      expect(result.registrationFinishCleared).toBe(false);
      expect(updateVRConfig).not.toHaveBeenCalled();
      expect(getVR2).not.toHaveBeenCalled();
      expect(resetDeviceIdentity).not.toHaveBeenCalled();
      expect(resetDeviceIdentityMock).not.toHaveBeenCalled();
      expect(unregister).toHaveBeenCalledWith(OLD);
      expect(del).toHaveBeenCalled();
    }
  });

  it('same_identity_alive: blocks offline removal within quiet threshold or when VR3 updateDate is missing', async () => {
    fetchLiveVr1.mockResolvedValue({
      rows: [vr1Row({ uuid: OLD, health: 'stopped' })],
      bizError: null,
      pagesFetched: 1,
    });
    fetchLiveVr3.mockResolvedValue({
      rows: [vr3Row({ uuid: OLD, updateDate: { $date: minutesAgo(15) } })],
      bizError: null,
      pagesFetched: 1,
    });
    getDeviceIdentity.mockResolvedValue({
      ok: true,
      uuid: OLD,
      name: 'vr-CE1',
      registration_status: 'ONLINE',
    });

    const preview = await previewVrInstanceDelete(OLD, { now: () => NOW });
    expect(preview.offlineRemovable).toBe(false);
    expect(preview.offlineBlockedBySameIdentity).toBe(true);
    expect(preview.deviceIdentityCheck).toBe('same_identity_alive');
    expect(preview.quietMinutes).toBe(15);

    await expect(
      deleteVrInstance(OLD, { forceOfflineRemove: true, offlineNow: () => NOW }),
    ).rejects.toMatchObject({ statusCode: 409, reason: 'not_offline_removable' });

    fetchLiveVr3.mockResolvedValue({
      rows: [vr3Row({ uuid: OLD, updateDate: null })],
      bizError: null,
      pagesFetched: 1,
    });
    const noTsPreview = await previewVrInstanceDelete(OLD, { now: () => NOW });
    expect(noTsPreview.offlineRemovable).toBe(false);
    expect(noTsPreview.offlineBlockedBySameIdentity).toBe(true);
    expect(unregister).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('same_identity_alive + quiet_timeout: allows offline removal once quiet threshold is reached without touching device', async () => {
    fetchLiveVr1.mockResolvedValue({
      rows: [vr1Row({ uuid: OLD, health: 'stopped' })],
      bizError: null,
      pagesFetched: 1,
    });
    fetchLiveVr3.mockResolvedValue({
      rows: [vr3Row({ uuid: OLD, updateDate: { $date: minutesAgo(120) } })],
      bizError: null,
      pagesFetched: 1,
    });
    getDeviceIdentity.mockResolvedValue({
      ok: true,
      uuid: OLD,
      name: 'vr-CE3',
      registration_status: 'OFFLINE',
    });

    const preview = await previewVrInstanceDelete(OLD, { now: () => NOW });
    expect(preview.offlineRemovable).toBe(true);
    expect(preview.offlineReason).toBe('quiet_timeout');
    expect(preview.deviceIdentityCheck).toBe('same_identity_alive');
    expect(preview.offlineBlockedBySameIdentity).toBe(false);
    expect(preview.quietMinutes).toBe(120);

    const resetDeviceIdentity = jest.fn(async () => undefined);
    const result = await deleteVrInstance(OLD, {
      forceOfflineRemove: true,
      offlineNow: () => NOW,
      resetDeviceIdentity,
    });
    expect(result.offlineReason).toBe('quiet_timeout');
    expect(result.deviceIdentityCheck).toBe('same_identity_alive');
    expect(result.quietMinutes).toBe(120);
    expect(result.deviceReverted).toBe(false);
    expect(updateVRConfig).not.toHaveBeenCalled();
    expect(resetDeviceIdentity).not.toHaveBeenCalled();
    expect(resetDeviceIdentityMock).not.toHaveBeenCalled();
    expect(unregister).toHaveBeenCalledWith(OLD);
    expect(del).toHaveBeenCalled();
  });

  it('quiet_timeout: falls back to 30m VR3 updateDate aging when device is unreachable or has no mgmt IP', async () => {
    // 1. 设备不可达且静默 20 分钟（< 30m）→ 不可摘除
    fetchLiveVr1.mockResolvedValue({
      rows: [vr1Row({ uuid: OLD, health: 'stopped' })],
      bizError: null,
      pagesFetched: 1,
    });
    fetchLiveVr3.mockResolvedValue({
      rows: [vr3Row({ uuid: OLD, updateDate: { $date: minutesAgo(20) } })],
      bizError: null,
      pagesFetched: 1,
    });
    getDeviceIdentity.mockRejectedValue(new Error('ETIMEDOUT'));

    const early = await detectOfflineRemovableInstance(OLD, { now: () => NOW });
    expect(early.removable).toBe(false);
    expect(early.deviceIdentityCheck).toBe('unreachable');
    expect(early.quietMinutes).toBe(20);
    expect(early.thresholdMinutes).toBe(30);

    // 2. 无 managementIp 且静默 35 分钟（>= 30m）→ 允许 quiet_timeout 摘除
    configFindOne.mockResolvedValue({
      uuid: OLD,
      role: 'CE',
      managementIp: '',
      rolePreSnapshot: `{"uuid":"${OLD}"}`,
    });
    fetchLiveVr3.mockResolvedValue({
      rows: [vr3Row({ uuid: OLD, updateDate: '2026-12-04T11:25:00.000+0000' })],
      bizError: null,
      pagesFetched: 1,
    });

    const result = await deleteVrInstance(OLD, {
      forceOfflineRemove: true,
      offlineNow: () => NOW,
    });
    expect(result.offlineReason).toBe('quiet_timeout');
    expect(result.deviceIdentityCheck).toBe('no_mgmt_ip');
    expect(result.quietMinutes).toBe(35);
    expect(result.thresholdMinutes).toBe(30);
    expect(unregister).toHaveBeenCalledWith(OLD);
    expect(resetDeviceIdentityMock).not.toHaveBeenCalled();
  });

  it('clamps ibr.offline_remove.quiet_minutes to [5, 43200]', () => {
    const spy = jest.spyOn(systemSettings, 'getSystemSetting');
    try {
      spy.mockReturnValue('1');
      expect(getOfflineRemoveThresholdMinutes()).toBe(5);
      spy.mockReturnValue('12');
      expect(getOfflineRemoveThresholdMinutes()).toBe(12);
      spy.mockReturnValue('999999');
      expect(getOfflineRemoveThresholdMinutes()).toBe(43200);
      spy.mockReturnValue('invalid');
      expect(getOfflineRemoveThresholdMinutes()).toBe(30);
    } finally {
      spy.mockRestore();
    }
  });

  it('503s conservatively when live VR1/VR3 fetch fails or returns bizError', async () => {
    fetchLiveVr1.mockRejectedValue(new Error('csm timeout'));
    await expect(
      deleteVrInstance(OLD, { forceOfflineRemove: true, offlineNow: () => NOW }),
    ).rejects.toMatchObject({ statusCode: 503, reason: 'device_read' });

    fetchLiveVr1.mockResolvedValue({ rows: [], bizError: null, pagesFetched: 1 });
    fetchLiveVr3.mockResolvedValue({
      rows: [],
      bizError: { code: 500, msg: 'vr3 err' },
      pagesFetched: 1,
    });
    await expect(previewVrInstanceDelete(OLD, { now: () => NOW })).rejects.toMatchObject({
      statusCode: 503,
      reason: 'device_read',
    });
    expect(unregister).not.toHaveBeenCalled();
  });

  it('conservatively refuses when VR3 updateDate is missing/unparsable or VR1 health is warning/running/unknown', async () => {
    for (const health of ['running', 'warning', 'unknown']) {
      fetchLiveVr1.mockResolvedValue({
        rows: [vr1Row({ uuid: OLD, health })],
        bizError: null,
        pagesFetched: 1,
      });
      fetchLiveVr3.mockResolvedValue({
        rows: [vr3Row({ uuid: OLD, updateDate: minutesAgo(600) })],
        bizError: null,
        pagesFetched: 1,
      });
      const v = await detectOfflineRemovableInstance(OLD, { now: () => NOW });
      expect(v.removable).toBe(false);
    }

    fetchLiveVr1.mockResolvedValue({
      rows: [vr1Row({ uuid: OLD, health: 'stopped' })],
      bizError: null,
      pagesFetched: 1,
    });
    getDeviceIdentity.mockRejectedValue(new Error('unreachable'));
    for (const badDate of [undefined, null, '', 'not-a-date']) {
      fetchLiveVr3.mockResolvedValue({
        rows: [vr3Row({ uuid: OLD, updateDate: badDate })],
        bizError: null,
        pagesFetched: 1,
      });
      const v = await detectOfflineRemovableInstance(OLD, { now: () => NOW });
      expect(v.removable).toBe(false);
    }
  });

  it('binders still win over offline removal', async () => {
    listBinders.mockResolvedValue([
      { type: 'srv6', id: 't1', name: 'tun-a', href: '/admin/interconnect/srv6' },
    ]);
    await expect(
      deleteVrInstance(OLD, { forceOfflineRemove: true, offlineNow: () => NOW }),
    ).rejects.toMatchObject({ reason: 'binders', statusCode: 409 });
    expect(fetchLiveVr1).not.toHaveBeenCalled();
    expect(unregister).not.toHaveBeenCalled();
  });

  it('without forceOfflineRemove an offline instance still follows R1 path', async () => {
    await expect(
      deleteVrInstance(OLD, {
        acknowledgeDrift: true,
        appliedTimeoutMs: 5,
        pollMs: 5,
        sleep,
      }),
    ).rejects.toMatchObject({ reason: 'not_applied' });
    expect(unregister).not.toHaveBeenCalled();
  });

  it('previewVrInstanceDelete injects clock and asserts real offlineRemovable / targetCreateDate / quietMinutes', async () => {
    fetchLiveVr1.mockResolvedValue({
      rows: [vr1Row({ uuid: OLD, health: 'stopped' })],
      bizError: null,
      pagesFetched: 1,
    });
    fetchLiveVr3.mockResolvedValue({
      rows: [vr3Row({ uuid: OLD, updateDate: minutesAgo(45) })],
      bizError: null,
      pagesFetched: 1,
    });
    getDeviceIdentity.mockResolvedValue({
      ok: true,
      uuid: '',
      name: '',
      registration_status: 'OFFLINE',
    });

    const preview = await previewVrInstanceDelete(OLD, { now: () => NOW });
    expect(preview.offlineRemovable).toBe(true);
    expect(preview.offlineReason).toBe('identity_replaced');
    expect(preview.deviceIdentityCheck).toBe('replaced');
    expect(preview.quietMinutes).toBe(45);
    expect(preview.targetCreateDate).toBe(Date.parse('2026-12-03T08:50:05Z'));
    expect(preview.vr3UpdateDate).toBe(minutesAgo(45));
  });

  it('parseMongoObjectIdMs extracts timestamp from 24-hex ObjectId and { $oid } wrapper', () => {
    expect(parseMongoObjectIdMs(OBJECT_ID_OLD)).toBe(Date.parse('2026-12-03T08:50:05Z'));
    expect(parseMongoObjectIdMs({ $oid: OBJECT_ID_OLD })).toBe(Date.parse('2026-12-03T08:50:05Z'));
    expect(parseMongoObjectIdMs('invalid')).toBeNull();
    expect(parseMongoObjectIdMs(null)).toBeNull();
  });

  it('regular delete falls back to VRCacheDevice / VRCacheBasic managementIp before cleanup when VRConfig lacks it', async () => {
    const basicFindOne = jest.fn(async () => ({
      uuid: OLD,
      data: JSON.stringify({ uuid: OLD, management_ip: '10.23.5.202' }),
    }));
    const deviceCacheFindOne = jest.fn(async () => null);
    configFindOne.mockResolvedValue(null);
    AppDataSource.getRepository.mockImplementation((entity: { name?: string }) => {
      const name = entity?.name ?? '';
      if (name === 'VRConfig') return { findOne: configFindOne, delete: del, find: jest.fn(async () => []) };
      if (name === 'VRCacheDevice') return { findOne: deviceCacheFindOne, delete: del, find: jest.fn(async () => []) };
      if (name === 'VRCacheBasic') return { findOne: basicFindOne, delete: del, find: jest.fn(async () => []) };
      return { find: jest.fn(async () => []), findOne: jest.fn(), delete: del };
    });

    const resetDeviceIdentity = jest.fn(async () => ({ ok: true, identity_cleared: true }));
    const res = await deleteVrInstance(OLD, { resetDeviceIdentity });
    expect(res.deviceIdentityCleared).toBe(true);
    expect(resetDeviceIdentity).toHaveBeenCalledWith({ uuid: OLD, managementIp: '10.23.5.202' });
    expect(del).toHaveBeenCalled();
  });

  it('does not leak device writeback or VR2 POST into forceRemoveOfflineInstance', () => {
    const src = fs.readFileSync(path.join(__dirname, 'vrInstanceDeleteService.ts'), 'utf8');
    const start = src.indexOf('async function forceRemoveOfflineInstance');
    const end = src.indexOf('async function waitUntilApplied');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);
    expect(body).not.toMatch(
      /clearDeviceRegistration|clearRegistrationFinish|resetRegistrationIdentity|updateVRConfig|pushVRConfig/,
    );
  });
});

describe('parseVrTimestampMs 时间格式（不依赖引擎宽松解析）', () => {
  const EXPECTED = Date.parse('2026-12-03T08:50:05.026Z');

  it('CSM 返回的无冒号偏移 +0000 按 UTC 解析', () => {
    expect(parseVrTimestampMs('2026-12-03T08:50:05.026+0000')).toBe(EXPECTED);
  });

  it('带冒号偏移 +00:00 / Z 结果一致', () => {
    expect(parseVrTimestampMs('2026-12-03T08:50:05.026+00:00')).toBe(EXPECTED);
    expect(parseVrTimestampMs('2026-12-03T08:50:05.026Z')).toBe(EXPECTED);
  });

  it('非零偏移正确换算（+0800 / +08:00 / -0530）', () => {
    const utc = Date.parse('2026-12-03T00:50:05.026Z');
    expect(parseVrTimestampMs('2026-12-03T08:50:05.026+0800')).toBe(utc);
    expect(parseVrTimestampMs('2026-12-03T08:50:05.026+08:00')).toBe(utc);
    expect(parseVrTimestampMs('2026-12-03T08:50:05.026-0530')).toBe(
      Date.parse('2026-12-03T14:20:05.026Z'),
    );
  });

  it('不带偏移的日期时间按 UTC 处理，与服务器本机时区无关', () => {
    expect(parseVrTimestampMs('2026-12-03T08:50:05')).toBe(Date.parse('2026-12-03T08:50:05Z'));
    expect(parseVrTimestampMs('2026-12-03T08:50:05.026')).toBe(EXPECTED);
    expect(parseVrTimestampMs('2026-12-03 08:50:05')).toBe(Date.parse('2026-12-03T08:50:05Z'));
  });

  it('数字毫秒、数字字符串、{ $date }、Date 保持原行为', () => {
    expect(parseVrTimestampMs(1796287805026)).toBe(1796287805026);
    expect(parseVrTimestampMs('1796287805026')).toBe(1796287805026);
    expect(parseVrTimestampMs({ $date: 1796287805026 })).toBe(1796287805026);
    expect(parseVrTimestampMs({ $date: '2026-12-03T08:50:05.026+0000' })).toBe(EXPECTED);
    expect(parseVrTimestampMs(new Date(EXPECTED))).toBe(EXPECTED);
  });

  it('空值与无法解析返回 null（保守失败）', () => {
    expect(parseVrTimestampMs(null)).toBeNull();
    expect(parseVrTimestampMs('')).toBeNull();
    expect(parseVrTimestampMs('not-a-date')).toBeNull();
  });
});

describe('normalizeIsoOffset', () => {
  it('±HHMM -> ±HH:MM', () => {
    expect(normalizeIsoOffset('2026-12-03T08:50:05.026+0000')).toBe('2026-12-03T08:50:05.026+00:00');
    expect(normalizeIsoOffset('2026-12-03T08:50:05-0530')).toBe('2026-12-03T08:50:05-05:30');
  });

  it('无偏移补 Z；已有 Z / 冒号偏移原样返回', () => {
    expect(normalizeIsoOffset('2026-12-03T08:50:05')).toBe('2026-12-03T08:50:05Z');
    expect(normalizeIsoOffset('2026-12-03T08:50:05Z')).toBe('2026-12-03T08:50:05Z');
    expect(normalizeIsoOffset('2026-12-03T08:50:05+08:00')).toBe('2026-12-03T08:50:05+08:00');
  });

  it('纯日期与其它格式不改动', () => {
    expect(normalizeIsoOffset('2026-12-03')).toBe('2026-12-03');
    expect(normalizeIsoOffset('not-a-date')).toBe('not-a-date');
  });
});
