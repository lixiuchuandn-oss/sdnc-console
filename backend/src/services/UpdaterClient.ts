import fs from 'fs';
import http from 'http';

export class UpdaterClientError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 502) {
    super(message);
    this.name = 'UpdaterClientError';
    this.statusCode = statusCode;
  }
}

export type UpdaterComponentRuntime = {
  component: 'console' | 'csmctl';
  service: string;
  containerId: string | null;
  containerStatus: string;
  image: string | null;
  imageVersion: string | null;
  imageBuildId: string | null;
  depLockSha256: string | null;
  activeHotfix: Record<string, unknown> | null;
  runtimeMeta?: Record<string, unknown>;
};

export type UpdaterJobDto = {
  jobId: string;
  action: 'apply' | 'rollback';
  bundleId: string | null;
  bundleType: string | null;
  operator: string;
  state: string;
  progress: number;
  components: string[];
  targetVersion: string | null;
  baseVersion: string | null;
  rollbackSupported: boolean;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  error: string | null;
  logs: string[];
};

export type UpdaterStatusDto = {
  updaterAvailable: boolean;
  updaterVersion: string;
  composeProjectName: string;
  freeDiskBytes: number;
  minHotfixFreeBytes: number;
  components: {
    console: UpdaterComponentRuntime;
    csmctl: UpdaterComponentRuntime;
  };
  activeJob: UpdaterJobDto | null;
  lastHistory: Record<string, unknown> | null;
  canRollback: boolean;
  rollbackMode?: 'hotfix' | 'image' | 'none';
  rollbackTargetJobId?: string | null;
  rollbackHint: string | null;
  manualRecovery?: UpdaterManualRecoveryDto | null;
};

/** 不可回滚整镜像升级失败且现场未人工恢复时由 updater 返回 */
export type UpdaterManualRecoveryDto = {
  jobId: string;
  targetVersion: string | null;
  components: string[];
  backupDir: string;
  error: string | null;
};

export type UpdaterPreflightReportDto = {
  compatible: boolean;
  errors: string[];
  warnings: string[];
  bundleId: string;
  bundleSizeBytes: number;
  freeDiskBytes: number;
  requiredFreeDiskBytes?: number;
  manifest: {
    schemaVersion: number;
    product: string;
    bundleType: string;
    targetVersion: string;
    baseVersion: string;
    minFromVersion?: string | null;
    baseImageBuildId?: string;
    components: string[];
    rollbackSupported: boolean;
    builtAt?: string;
    gitCommit?: string;
    releaseNotes?: string;
  };
  artifacts: Array<{
    component: string;
    kind: string;
    path: string;
    repoTag?: string | null;
    sizeBytes: number;
    sha256: string;
  }>;
  runtimeComponents: Record<string, UpdaterComponentRuntime>;
};

export type UpdaterHistoryDto = {
  items: Array<Record<string, unknown>>;
  total: number;
  page: number;
  pageSize: number;
};

export class UpdaterClient {
  static getSocketPath(): string {
    return String(process.env.SDNC_UPDATER_SOCK || '').trim();
  }

  static getToken(): string {
    return String(process.env.SDNC_UPDATER_TOKEN || '').trim();
  }

  static isSocketAvailable(): boolean {
    const sock = this.getSocketPath();
    if (!sock) return false;
    try {
      return fs.existsSync(sock);
    } catch {
      return false;
    }
  }

  private static request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    apiPath: string,
    body?: unknown,
    timeoutMs = 30_000,
  ): Promise<T> {
    const socketPath = this.getSocketPath();
    if (!socketPath) {
      return Promise.reject(new UpdaterClientError('宿主机升级服务（SDNC_UPDATER_SOCK）未配置', 503));
    }

    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined;
    const token = this.getToken();

    return new Promise<T>((resolve, reject) => {
      const headers: Record<string, string | number> = {
        Accept: 'application/json',
      };
      if (token) headers['X-Updater-Token'] = token;
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = payload.length;
      }

      const req = http.request(
        {
          socketPath,
          path: apiPath,
          method,
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8').trim();
            let parsed: any = {};
            if (text) {
              try {
                parsed = JSON.parse(text);
              } catch {
                parsed = { message: text };
              }
            }
            const status = res.statusCode || 500;
            if (status >= 200 && status < 300) {
              resolve(parsed as T);
            } else {
              const msg = String(parsed?.message || `sdnc-updater 请求失败 (HTTP ${status})`);
              reject(new UpdaterClientError(msg, status));
            }
          });
        },
      );

      req.on('timeout', () => {
        req.destroy(new UpdaterClientError('连接 sdnc-updater 超时', 504));
      });
      req.on('error', (err: Error & { code?: string }) => {
        if (err instanceof UpdaterClientError) {
          reject(err);
          return;
        }
        const unavailable = err.code === 'ENOENT' || err.code === 'ECONNREFUSED' || err.code === 'EACCES';
        reject(
          new UpdaterClientError(
            unavailable ? '宿主机 sdnc-updater 服务未启动或不可达' : `sdnc-updater 通信失败: ${err.message}`,
            unavailable ? 503 : 502,
          ),
        );
      });

      if (payload) req.write(payload);
      req.end();
    });
  }

  static getStatus(): Promise<UpdaterStatusDto> {
    return this.request<UpdaterStatusDto>('GET', '/v1/status', undefined, 10_000);
  }

  static inspectBundle(bundleId: string): Promise<UpdaterPreflightReportDto> {
    return this.request<UpdaterPreflightReportDto>('POST', '/v1/inspect', { bundleId }, 300_000);
  }

  static deleteBundle(bundleId: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>('DELETE', `/v1/bundles/${encodeURIComponent(bundleId)}`, undefined, 10_000);
  }

  static createJob(payload: { jobId?: string; bundleId: string; operator: string }): Promise<UpdaterJobDto> {
    return this.request<UpdaterJobDto>('POST', '/v1/jobs', payload, 15_000);
  }

  static getJob(jobId: string): Promise<UpdaterJobDto> {
    return this.request<UpdaterJobDto>('GET', `/v1/jobs/${encodeURIComponent(jobId)}`, undefined, 10_000);
  }

  static triggerRollback(payload: { operator: string; jobId?: string }): Promise<UpdaterJobDto> {
    return this.request<UpdaterJobDto>('POST', '/v1/rollback', payload, 15_000);
  }

  static getHistory(page = 1, pageSize = 20): Promise<UpdaterHistoryDto> {
    return this.request<UpdaterHistoryDto>(
      'GET',
      `/v1/history?page=${encodeURIComponent(String(page))}&pageSize=${encodeURIComponent(String(pageSize))}`,
      undefined,
      10_000,
    );
  }
}
