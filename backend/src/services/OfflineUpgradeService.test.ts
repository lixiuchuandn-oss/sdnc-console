import fs from 'fs';
import os from 'os';
import path from 'path';
import * as sqliteWriteLock from '../utils/sqliteWriteLock';
import { isUpgradeInProgress, setUpgradeInProgress } from '../utils/upgradeMaintenanceGate';
import { OfflineUpgradeService } from './OfflineUpgradeService';
import { UpdaterClient, UpdaterClientError } from './UpdaterClient';
import { UpgradeUploadService } from './UpgradeUploadService';

describe('OfflineUpgradeService', () => {
  const origSock = process.env.SDNC_UPDATER_SOCK;
  const origHotfixMeta = process.env.TOWER_RUNTIME_HOTFIX_META;
  const origAppRoot = process.env.SDNC_APP_ROOT;

  afterEach(() => {
    setUpgradeInProgress(false);
    jest.restoreAllMocks();
    if (origSock !== undefined) process.env.SDNC_UPDATER_SOCK = origSock;
    else delete process.env.SDNC_UPDATER_SOCK;
    if (origHotfixMeta !== undefined) process.env.TOWER_RUNTIME_HOTFIX_META = origHotfixMeta;
    else delete process.env.TOWER_RUNTIME_HOTFIX_META;
    if (origAppRoot !== undefined) process.env.SDNC_APP_ROOT = origAppRoot;
    else delete process.env.SDNC_APP_ROOT;
  });

  it('returns graceful degraded status when SDNC_UPDATER_SOCK is missing', async () => {
    delete process.env.SDNC_UPDATER_SOCK;
    const status = await OfflineUpgradeService.getStatus();
    expect(status.updaterAvailable).toBe(false);
    expect(status.canRollback).toBe(false);
    expect(status.consoleProbe.runtimeVersion).toBeTruthy();
  });

  it('reads runtime probe with active hotfix metadata when TOWER_RUNTIME_HOTFIX_META is set', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdnc-hf-meta-'));
    try {
      const metaPath = path.join(tmpDir, 'patch-meta.json');
      fs.writeFileSync(
        metaPath,
        JSON.stringify({ targetVersion: '1.0.3-hf.99', baseVersion: '1.0.3' }),
        'utf8',
      );
      process.env.TOWER_RUNTIME_HOTFIX_META = metaPath;
      const probe = OfflineUpgradeService.getRuntimeProbeInfo();
      expect(probe.activeHotfixVersion).toBe('1.0.3-hf.99');
      expect(probe.runtimeVersion).toBe('1.0.3-hf.99');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('blocks applyBundle with 409 when active VR/SQLite write lock exists', async () => {
    jest.spyOn(sqliteWriteLock, 'hasActiveWriteLocks').mockReturnValue(true);
    await expect(OfflineUpgradeService.applyBundle('bundle-1.zip', 'admin')).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it('activates maintenance gate on applyBundle and releases on terminal getJob', async () => {
    jest.spyOn(sqliteWriteLock, 'hasActiveWriteLocks').mockReturnValue(false);
    jest.spyOn(UpdaterClient, 'createJob').mockImplementation(async (payload) => ({
      jobId: payload.jobId || 'job-x',
      action: 'apply',
      bundleId: payload.bundleId,
      bundleType: 'hotfix',
      operator: payload.operator,
      state: 'PENDING',
      progress: 5,
      components: ['console'],
      targetVersion: '1.0.3-hf.1',
      baseVersion: '1.0.3',
      rollbackSupported: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
      logs: [],
    }));

    const job = await OfflineUpgradeService.applyBundle('bundle-1.zip', 'admin');
    expect(job.state).toBe('PENDING');

    // 重复提交应被维护门禁 409 拦截
    await expect(OfflineUpgradeService.applyBundle('bundle-2.zip', 'admin')).rejects.toMatchObject({
      statusCode: 409,
    });

    jest.spyOn(UpdaterClient, 'getJob').mockResolvedValueOnce({
      ...job,
      state: 'SUCCEEDED',
      progress: 100,
    });
    const done = await OfflineUpgradeService.getJob(job.jobId);
    expect(done.state).toBe('SUCCEEDED');

    // 终态后门禁自动释放
    const job2 = await OfflineUpgradeService.applyBundle('bundle-2.zip', 'admin');
    expect(job2.bundleId).toBe('bundle-2.zip');
  });

  it('releases maintenance gate in background once job reaches terminal state', async () => {
    jest.useFakeTimers();
    try {
      jest.spyOn(sqliteWriteLock, 'hasActiveWriteLocks').mockReturnValue(false);
      jest.spyOn(UpdaterClient, 'createJob').mockImplementation(async (payload) => ({
        jobId: payload.jobId || 'job-bg',
        action: 'apply',
        bundleId: payload.bundleId,
        bundleType: 'hotfix',
        operator: payload.operator,
        state: 'PENDING',
        progress: 5,
        components: ['csmctl'],
        targetVersion: '1.0.3-hf.1',
        baseVersion: '1.0.3',
        rollbackSupported: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        finishedAt: null,
        error: null,
        logs: [],
      }));
      const job = await OfflineUpgradeService.applyBundle('bundle-bg.zip', 'admin');
      expect(isUpgradeInProgress()).toBe(true);

      const getJob = jest
        .spyOn(UpdaterClient, 'getJob')
        .mockResolvedValueOnce({ ...job, state: 'VERIFYING', progress: 85 })
        .mockResolvedValueOnce({ ...job, state: 'SUCCEEDED', progress: 100 });

      await jest.advanceTimersByTimeAsync(3_100);
      expect(isUpgradeInProgress()).toBe(true);
      await jest.advanceTimersByTimeAsync(3_100);
      expect(isUpgradeInProgress()).toBe(false);
      expect(getJob).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('refuses to delete a bundle the updater reports as in use', async () => {
    process.env.SDNC_UPDATER_SOCK = '/tmp/fake-updater.sock';
    jest
      .spyOn(UpdaterClient, 'deleteBundle')
      .mockRejectedValueOnce(new UpdaterClientError('BUSY: 离线包正被任务使用', 409));
    const localDelete = jest.spyOn(UpgradeUploadService, 'deleteBundleLocal');
    await expect(OfflineUpgradeService.deleteBundle('bundle-busy.zip')).rejects.toMatchObject({ statusCode: 409 });
    expect(localDelete).not.toHaveBeenCalled();
  });

  it('forwards image rollbackMode and rollbackTargetJobId from updater getStatus', async () => {
    process.env.SDNC_UPDATER_SOCK = '/tmp/fake-updater.sock';
    jest.spyOn(UpdaterClient, 'getStatus').mockResolvedValueOnce({
      updaterAvailable: true,
      updaterVersion: '1.1.0-phase2',
      composeProjectName: 'sdnc-console',
      freeDiskBytes: 20 * 1024 * 1024 * 1024,
      minHotfixFreeBytes: 1024 * 1024 * 1024,
      components: {
        console: {
          component: 'console',
          service: 'sdnc-console',
          containerId: 'c1',
          containerStatus: 'running',
          image: 'sdnc/console:1.1.0',
          imageVersion: '1.1.0',
          imageBuildId: 'b1',
          depLockSha256: 'd1',
          activeHotfix: null,
        },
        csmctl: {
          component: 'csmctl',
          service: 'sdnc-csmctl',
          containerId: 'c2',
          containerStatus: 'running',
          image: 'sdnc/csmctl:1.1.0',
          imageVersion: '1.1.0',
          imageBuildId: 'b2',
          depLockSha256: 'd2',
          activeHotfix: null,
        },
      },
      activeJob: null,
      lastHistory: null,
      canRollback: true,
      rollbackMode: 'image',
      rollbackTargetJobId: 'job-img-1',
      rollbackHint: '可回滚至整镜像升级前快照',
    });

    const st = await OfflineUpgradeService.getStatus();
    expect(st.canRollback).toBe(true);
    expect(st.rollbackMode).toBe('image');
    expect(st.rollbackTargetJobId).toBe('job-img-1');
    expect(st.manualRecovery).toBeNull();
  });

  it('forwards manualRecovery when an irreversible image upgrade failed', async () => {
    process.env.SDNC_UPDATER_SOCK = '/tmp/fake-updater.sock';
    const manualRecovery = {
      jobId: 'job-norb',
      targetVersion: '1.2.0',
      components: ['console'],
      backupDir: '/opt/sdnc-stack/backups/job-norb',
      error: 'sdnc-console 整镜像健康验收超时',
    };
    jest.spyOn(UpdaterClient, 'getStatus').mockResolvedValueOnce({
      updaterAvailable: true,
      updaterVersion: '1.1.0-phase2',
      composeProjectName: 'sdnc-console',
      freeDiskBytes: 10 * 1024 * 1024 * 1024,
      minHotfixFreeBytes: 1024,
      components: {} as never,
      activeJob: null,
      lastHistory: null,
      canRollback: false,
      rollbackMode: 'none',
      rollbackTargetJobId: null,
      rollbackHint: '失败且声明不可回滚，现场已保留',
      manualRecovery,
    });

    const st = await OfflineUpgradeService.getStatus();
    expect(st.canRollback).toBe(false);
    expect(st.manualRecovery).toEqual(manualRecovery);
  });
});
