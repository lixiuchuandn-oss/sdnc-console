import fs from 'fs';
import os from 'os';
import path from 'path';
import * as sqliteWriteLock from '../utils/sqliteWriteLock';
import { setUpgradeInProgress } from '../utils/upgradeMaintenanceGate';
import { OfflineUpgradeService } from './OfflineUpgradeService';
import { UpdaterClient } from './UpdaterClient';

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
});
