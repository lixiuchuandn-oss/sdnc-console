import fs from 'fs';
import path from 'path';
import { resolveBackendRoot } from '../utils/resolveBackendRoot';
import { resolveStaticPublicRoot } from '../utils/resolveStaticPublicRoot';
import { hasActiveWriteLocks } from '../utils/sqliteWriteLock';
import {
  getUpgradeMaintenanceJobId,
  isUpgradeInProgress,
  setUpgradeInProgress,
} from '../utils/upgradeMaintenanceGate';
import {
  UpdaterClient,
  UpdaterClientError,
  type UpdaterHistoryDto,
  type UpdaterJobDto,
  type UpdaterManualRecoveryDto,
  type UpdaterPreflightReportDto,
  type UpdaterStatusDto,
} from './UpdaterClient';
import { DEFAULT_UPGRADE_CHUNK_SIZE, UpgradeUploadService } from './UpgradeUploadService';

export type ConsoleRuntimeProbe = {
  runtimeVersion: string;
  imageVersion: string;
  imageBuildId: string | null;
  depLockSha256: string | null;
  activeHotfixVersion: string | null;
  activeHotfix: Record<string, unknown> | null;
  frontendBuildStamp: {
    builtAt?: string;
    version?: string;
    gitCommit?: string;
  } | null;
};

export type OfflineUpgradeCombinedStatus = {
  updaterAvailable: boolean;
  updaterError?: string;
  updaterVersion?: string;
  composeProjectName?: string;
  freeDiskBytes?: number;
  minHotfixFreeBytes?: number;
  defaultChunkSizeBytes: number;
  upgradeInProgress: boolean;
  runtimeVersion: string;
  consoleProbe: ConsoleRuntimeProbe;
  components?: UpdaterStatusDto['components'];
  activeJob: UpdaterJobDto | null;
  lastHistory: Record<string, unknown> | null;
  canRollback: boolean;
  rollbackMode?: 'hotfix' | 'image' | 'none';
  rollbackTargetJobId?: string | null;
  rollbackHint: string | null;
  manualRecovery: UpdaterManualRecoveryDto | null;
};

const TERMINAL_STATES = new Set(['SUCCEEDED', 'FAILED', 'ROLLED_BACK', 'ROLLBACK_FAILED']);
const MAINTENANCE_WATCH_INTERVAL_MS = 3_000;
const MAINTENANCE_WATCH_MAX_MS = 2 * 60 * 60 * 1000;

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export class OfflineUpgradeError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 500) {
    super(message);
    this.name = 'OfflineUpgradeError';
    this.statusCode = statusCode;
  }
}

export class OfflineUpgradeService {
  /** 返回当前 sdnc-console 容器运行态版本、基础镜像信息及热补丁生效标记 */
  static getRuntimeProbeInfo(): ConsoleRuntimeProbe {
    const appRoot = resolveBackendRoot();
    const pkg = readJsonSafe(path.join(appRoot, 'package.json'));
    const imageMeta = readJsonSafe(path.join(appRoot, '.image-meta.json'));

    const hotfixMetaPath = String(process.env.TOWER_RUNTIME_HOTFIX_META || '').trim();
    const hotfixMeta = hotfixMetaPath ? readJsonSafe(hotfixMetaPath) : null;

    const publicRoot = resolveStaticPublicRoot(__dirname);
    const stampRaw = readJsonSafe(path.join(publicRoot, '.tower-build-stamp.json'));

    const imageVersion = String(imageMeta?.imageVersion || pkg?.version || 'unknown');
    const activeHotfixVersion =
      hotfixMeta?.targetVersion != null ? String(hotfixMeta.targetVersion) : null;

    return {
      runtimeVersion: activeHotfixVersion || imageVersion,
      imageVersion,
      imageBuildId: imageMeta?.imageBuildId != null ? String(imageMeta.imageBuildId) : null,
      depLockSha256: imageMeta?.depLockSha256 != null ? String(imageMeta.depLockSha256) : null,
      activeHotfixVersion,
      activeHotfix: hotfixMeta,
      frontendBuildStamp: stampRaw
        ? {
            builtAt: stampRaw.builtAt != null ? String(stampRaw.builtAt) : undefined,
            version: stampRaw.version != null ? String(stampRaw.version) : undefined,
            gitCommit: stampRaw.gitCommit != null ? String(stampRaw.gitCommit) : undefined,
          }
        : null,
    };
  }

  static async getStatus(): Promise<OfflineUpgradeCombinedStatus> {
    const probe = this.getRuntimeProbeInfo();
    if (!UpdaterClient.getSocketPath()) {
      return {
        updaterAvailable: false,
        updaterError: '未配置宿主机升级服务（SDNC_UPDATER_SOCK），请先运行安装迁移脚本启用一键升级',
        defaultChunkSizeBytes: DEFAULT_UPGRADE_CHUNK_SIZE,
        upgradeInProgress: isUpgradeInProgress(),
        runtimeVersion: probe.runtimeVersion,
        consoleProbe: probe,
        activeJob: null,
        lastHistory: null,
        canRollback: false,
        rollbackMode: 'none',
        rollbackTargetJobId: null,
        rollbackHint: '宿主机升级服务尚未接通',
        manualRecovery: null,
      };
    }

    try {
      const st = await UpdaterClient.getStatus();
      if (!st.activeJob && isUpgradeInProgress()) {
        setUpgradeInProgress(false);
      } else if (st.activeJob && TERMINAL_STATES.has(st.activeJob.state)) {
        setUpgradeInProgress(false);
      }
      return {
        updaterAvailable: true,
        updaterVersion: st.updaterVersion,
        composeProjectName: st.composeProjectName,
        freeDiskBytes: st.freeDiskBytes,
        minHotfixFreeBytes: st.minHotfixFreeBytes,
        defaultChunkSizeBytes: DEFAULT_UPGRADE_CHUNK_SIZE,
        upgradeInProgress: isUpgradeInProgress() || Boolean(st.activeJob),
        runtimeVersion: probe.runtimeVersion,
        consoleProbe: probe,
        components: st.components,
        activeJob: st.activeJob,
        lastHistory: st.lastHistory,
        canRollback: st.canRollback,
        rollbackMode: st.rollbackMode || (st.canRollback ? 'hotfix' : 'none'),
        rollbackTargetJobId: st.rollbackTargetJobId ?? null,
        rollbackHint: st.rollbackHint,
        manualRecovery: st.manualRecovery ?? null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        updaterAvailable: false,
        updaterError: msg,
        defaultChunkSizeBytes: DEFAULT_UPGRADE_CHUNK_SIZE,
        upgradeInProgress: isUpgradeInProgress(),
        runtimeVersion: probe.runtimeVersion,
        consoleProbe: probe,
        activeJob: null,
        lastHistory: null,
        canRollback: false,
        rollbackMode: 'none',
        rollbackTargetJobId: null,
        rollbackHint: msg,
        manualRecovery: null,
      };
    }
  }

  static async inspectBundle(bundleId: string): Promise<UpdaterPreflightReportDto> {
    return UpdaterClient.inspectBundle(bundleId);
  }

  static async deleteBundle(bundleId: string): Promise<{ deleted: boolean }> {
    if (!UpdaterClient.getSocketPath()) {
      return { deleted: UpgradeUploadService.deleteBundleLocal(bundleId) };
    }
    let remoteDeleted = false;
    try {
      remoteDeleted = (await UpdaterClient.deleteBundle(bundleId)).deleted;
    } catch (err) {
      if (err instanceof UpdaterClientError && err.statusCode === 409) {
        throw new OfflineUpgradeError(err.message, 409);
      }
    }
    const localDeleted = UpgradeUploadService.deleteBundleLocal(bundleId);
    return { deleted: localDeleted || remoteDeleted };
  }

  private static maintenanceWatchTimer: NodeJS.Timeout | null = null;

  /** 维护闸门在受理后由后台轮询任务终态释放，不依赖前端轮询 /status 或 /jobs */
  private static startMaintenanceWatch(jobId: string): void {
    this.stopMaintenanceWatch();
    const startedAt = Date.now();
    let notFoundCount = 0;
    let polling = false;
    const timer = setInterval(async () => {
      if (polling) return;
      if (!isUpgradeInProgress() || getUpgradeMaintenanceJobId() !== jobId) {
        this.stopMaintenanceWatch();
        return;
      }
      if (Date.now() - startedAt > MAINTENANCE_WATCH_MAX_MS) {
        setUpgradeInProgress(false);
        this.stopMaintenanceWatch();
        return;
      }
      polling = true;
      try {
        const job = await UpdaterClient.getJob(jobId);
        notFoundCount = 0;
        if (TERMINAL_STATES.has(job.state) && getUpgradeMaintenanceJobId() === jobId) {
          setUpgradeInProgress(false);
          this.stopMaintenanceWatch();
        }
      } catch (err) {
        if (err instanceof UpdaterClientError && err.statusCode === 404) {
          notFoundCount += 1;
          if (notFoundCount >= 3 && getUpgradeMaintenanceJobId() === jobId) {
            setUpgradeInProgress(false);
            this.stopMaintenanceWatch();
          }
        }
      } finally {
        polling = false;
      }
    }, MAINTENANCE_WATCH_INTERVAL_MS);
    timer.unref?.();
    this.maintenanceWatchTimer = timer;
  }

  private static stopMaintenanceWatch(): void {
    if (this.maintenanceWatchTimer) {
      clearInterval(this.maintenanceWatchTimer);
      this.maintenanceWatchTimer = null;
    }
  }

  private static assertCanEnterMaintenance(): void {
    if (isUpgradeInProgress()) {
      throw new OfflineUpgradeError(
        `已有升级任务正在进行中（${getUpgradeMaintenanceJobId() || 'active'}），请勿重复提交`,
        409,
      );
    }
    if (hasActiveWriteLocks()) {
      throw new OfflineUpgradeError('当前有 IBR 设备配置下发正在进行中，请等待业务下发完成后再执行升级', 409);
    }
  }

  static async applyBundle(bundleId: string, operator: string): Promise<UpdaterJobDto> {
    this.assertCanEnterMaintenance();
    const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setUpgradeInProgress(true, jobId);
    try {
      const job = await UpdaterClient.createJob({ jobId, bundleId, operator });
      if (TERMINAL_STATES.has(job.state)) {
        setUpgradeInProgress(false);
      } else {
        this.startMaintenanceWatch(jobId);
      }
      return job;
    } catch (err) {
      setUpgradeInProgress(false);
      if (err instanceof UpdaterClientError) {
        throw new OfflineUpgradeError(err.message, err.statusCode);
      }
      throw err;
    }
  }

  static async getJob(jobId: string): Promise<UpdaterJobDto> {
    const job = await UpdaterClient.getJob(jobId);
    if (TERMINAL_STATES.has(job.state) && getUpgradeMaintenanceJobId() === job.jobId) {
      setUpgradeInProgress(false);
    }
    return job;
  }

  static async rollback(operator: string): Promise<UpdaterJobDto> {
    this.assertCanEnterMaintenance();
    const jobId = `rb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setUpgradeInProgress(true, jobId);
    try {
      const job = await UpdaterClient.triggerRollback({ jobId, operator });
      if (TERMINAL_STATES.has(job.state)) {
        setUpgradeInProgress(false);
      } else {
        this.startMaintenanceWatch(jobId);
      }
      return job;
    } catch (err) {
      setUpgradeInProgress(false);
      if (err instanceof UpdaterClientError) {
        throw new OfflineUpgradeError(err.message, err.statusCode);
      }
      throw err;
    }
  }

  static async getHistory(page = 1, pageSize = 20): Promise<UpdaterHistoryDto> {
    if (!UpdaterClient.getSocketPath()) {
      return { items: [], total: 0, page, pageSize };
    }
    return UpdaterClient.getHistory(page, pageSize);
  }
}
