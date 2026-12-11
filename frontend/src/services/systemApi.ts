import { apiRequest, apiPost, apiDelete, apiPatch, apiUpload, API_BASE_URL } from './api';
import type { AdminPasswordPolicy } from '../utils/adminPasswordPolicy';
import { getToken } from '../utils/tokenStorage';

const API_BASE = '/api/system';

/** 未登录可读：后端 system-settings 中全部 ui.* 扁平 KV */
/** 未登录可读：管理员密码策略（与后端 auth.admin_password_policy 一致） */
export type PublicAdminAuthConfig = {
  pageTimeoutMinutes: number;
};

export async function getPublicAdminAuthConfig(): Promise<PublicAdminAuthConfig | null> {
  const url = `${API_BASE_URL.replace(/\/$/, '')}/api/public/admin-auth-config`;
  const res = await fetch(url, { method: 'GET', credentials: 'include', headers: { Accept: 'application/json' } });
  if (!res.ok) return null;
  const json = await res.json();
  const d = json?.data;
  if (!d || typeof d !== 'object') return null;
  return d as PublicAdminAuthConfig;
}

export async function getPublicAdminPasswordPolicy(): Promise<AdminPasswordPolicy | null> {
  const url = `${API_BASE_URL.replace(/\/$/, '')}/api/public/admin-password-policy`;
  const res = await fetch(url, { method: 'GET', credentials: 'include', headers: { Accept: 'application/json' } });
  if (!res.ok) return null;
  const json = await res.json();
  const d = json?.data;
  if (!d || typeof d !== 'object') return null;
  return d as AdminPasswordPolicy;
}

export async function getPublicSystemUi(): Promise<Record<string, string> | null> {
  const url = `${API_BASE_URL.replace(/\/$/, '')}/api/public/system-ui`;
  const res = await fetch(url, { method: 'GET', credentials: 'include', headers: { Accept: 'application/json' } });
  if (!res.ok) return null;
  const json = await res.json();
  const d = json?.data;
  if (!d || typeof d !== 'object') return null;
  return d as Record<string, string>;
}

export async function uploadSecurityLogs(files: File[]): Promise<{ ok: boolean; count: number; files: { fileName: string }[] }> {
  const form = new FormData();
  files.forEach(f => form.append('files', f, f.name));
  return await apiUpload(`${API_BASE}/upload-security-logs`, form);
}

export async function listSecurityLogs(): Promise<{ logs: { fileName: string; sizeBytes: number; modifiedAt: number; ext: string }[] }> {
  return await apiRequest(`${API_BASE}/security-logs`);
}

export async function getSystemSetting(key: string): Promise<any> {
  const data = await apiRequest(`${API_BASE}/settings/${key}`);
  return data?.data || data;
}

export async function updateSystemSetting(key: string, value: string): Promise<{ key: string; value: string }> {
  const data = await apiPatch(`${API_BASE}/settings/${key}`, { value });
  return data?.data || data;
}

export type CsmctlIntegrationStatus = {
  configured: boolean;
  source: 'env' | 'default' | 'none';
  address?: string;
  reachable: boolean;
  httpStatus?: number;
  error?: string;
};

/** CSMCTL 对接地址（只读，由部署环境变量决定）与实时探活 */
export async function getCsmctlIntegrationStatus(): Promise<CsmctlIntegrationStatus> {
  const data = await apiRequest(`${API_BASE}/integration/csmctl`, {
    skipCache: true,
    enableRetry: false,
  });
  return data?.data || data;
}

export type UpgradeComponentRuntimeDto = {
  component: 'console' | 'csmctl';
  service: string;
  containerId: string | null;
  containerStatus: string;
  image: string | null;
  imageVersion: string | null;
  imageBuildId: string | null;
  depLockSha256: string | null;
  activeHotfix: {
    targetVersion?: string;
    baseVersion?: string;
    gitCommit?: string;
    builtAt?: string;
    appliedAt?: string;
    releaseNotes?: string;
  } | null;
  runtimeMeta?: {
    activeHotfixVersion?: string | null;
    imageVersion?: string;
    startedAt?: string;
  };
};

export type UpgradeJobDto = {
  jobId: string;
  action: 'apply' | 'rollback';
  bundleId: string | null;
  bundleType: string | null;
  operator: string;
  state: 'PENDING' | 'VALIDATING' | 'BACKING_UP' | 'APPLYING' | 'RESTARTING' | 'VERIFYING' | 'SUCCEEDED' | 'FAILED' | 'ROLLING_BACK' | 'ROLLED_BACK' | 'ROLLBACK_FAILED' | string;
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

export type UpgradeStatusDto = {
  updaterAvailable: boolean;
  updaterError?: string;
  updaterVersion?: string;
  composeProjectName?: string;
  freeDiskBytes?: number;
  minHotfixFreeBytes?: number;
  defaultChunkSizeBytes: number;
  upgradeInProgress: boolean;
  runtimeVersion: string;
  consoleProbe: {
    runtimeVersion: string;
    imageVersion: string;
    imageBuildId: string | null;
    activeHotfixVersion: string | null;
    activeHotfix: Record<string, unknown> | null;
    frontendBuildStamp: {
      builtAt?: string;
      version?: string;
      gitCommit?: string;
    } | null;
  };
  components?: {
    console: UpgradeComponentRuntimeDto;
    csmctl: UpgradeComponentRuntimeDto;
  };
  activeJob: UpgradeJobDto | null;
  lastHistory: Record<string, unknown> | null;
  canRollback: boolean;
  rollbackMode?: 'hotfix' | 'image' | 'none';
  rollbackTargetJobId?: string | null;
  rollbackHint: string | null;
  manualRecovery?: {
    jobId: string;
    targetVersion: string | null;
    components: string[];
    backupDir: string;
    error: string | null;
  } | null;
};

export type UpgradeUploadInitDto = {
  uploadId: string;
  fileName: string;
  totalSize: number;
  chunkSize: number;
  totalChunks: number;
};

export type UpgradePreflightReportDto = {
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
  runtimeComponents: Record<string, UpgradeComponentRuntimeDto>;
};

export type UpgradeHistoryItemDto = {
  jobId: string;
  action: 'apply' | 'rollback';
  bundleId: string | null;
  bundleType: string | null;
  targetVersion: string | null;
  baseVersion: string | null;
  components: string[];
  rollbackSupported: boolean;
  operator: string;
  state: string;
  error: string | null;
  startedAt: string;
  finishedAt: string;
};

export type UpgradeHistoryDto = {
  items: UpgradeHistoryItemDto[];
  total: number;
  page: number;
  pageSize: number;
};

const UPGRADE_BASE = `${API_BASE}/upgrade`;

export async function getUpgradeStatus(): Promise<UpgradeStatusDto> {
  const res = (await apiRequest(`${UPGRADE_BASE}/status`)) as { data?: UpgradeStatusDto };
  if (res?.data) return res.data;
  return res as unknown as UpgradeStatusDto;
}

export async function initUpgradeUpload(payload: {
  fileName: string;
  totalSize: number;
  chunkSize?: number;
  fileSha256?: string;
}): Promise<UpgradeUploadInitDto> {
  const res = (await apiPost(`${UPGRADE_BASE}/uploads/init`, payload, { enableRetry: false })) as { data?: UpgradeUploadInitDto };
  if (res?.data) return res.data;
  return res as unknown as UpgradeUploadInitDto;
}

export async function uploadUpgradeChunk(
  uploadId: string,
  index: number,
  chunk: Blob,
  chunkSha256?: string,
): Promise<{ uploadId: string; index: number; size: number; sha256: string }> {
  const base = API_BASE_URL.replace(/\/$/, '');
  const url = `${base}${UPGRADE_BASE}/uploads/${encodeURIComponent(uploadId)}/chunks/${index}`;
  const token = getToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (chunkSha256) headers['X-Chunk-Sha256'] = chunkSha256;

  const res = await fetch(url, {
    method: 'PUT',
    credentials: 'include',
    headers,
    body: chunk,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(String((json as { message?: string })?.message || `分片 ${index} 上传失败 (${res.status})`));
  }
  return (json as { data?: any })?.data || json;
}

export async function completeUpgradeUpload(uploadId: string): Promise<UpgradePreflightReportDto> {
  const res = (await apiPost(`${UPGRADE_BASE}/uploads/${encodeURIComponent(uploadId)}/complete`, {}, { enableRetry: false })) as {
    data?: UpgradePreflightReportDto;
  };
  if (res?.data) return res.data;
  return res as unknown as UpgradePreflightReportDto;
}

export async function deleteUpgradeBundle(bundleId: string): Promise<{ deleted: boolean }> {
  const res = (await apiDelete(`${UPGRADE_BASE}/bundles/${encodeURIComponent(bundleId)}`, undefined, { enableRetry: false })) as {
    data?: { deleted: boolean };
  };
  if (res?.data) return res.data;
  return res as unknown as { deleted: boolean };
}

export async function applyUpgradeBundle(bundleId: string): Promise<UpgradeJobDto> {
  const res = (await apiPost(`${UPGRADE_BASE}/apply`, { bundleId }, { enableRetry: false })) as { data?: UpgradeJobDto };
  if (res?.data) return res.data;
  return res as unknown as UpgradeJobDto;
}

export async function getUpgradeJob(jobId: string): Promise<UpgradeJobDto> {
  const res = (await apiRequest(`${UPGRADE_BASE}/jobs/${encodeURIComponent(jobId)}`, {
    enableRetry: false,
    enableDeduplication: false,
  })) as { data?: UpgradeJobDto };
  if (res?.data) return res.data;
  return res as unknown as UpgradeJobDto;
}

export async function triggerUpgradeRollback(): Promise<UpgradeJobDto> {
  const res = (await apiPost(`${UPGRADE_BASE}/rollback`, {}, { enableRetry: false })) as { data?: UpgradeJobDto };
  if (res?.data) return res.data;
  return res as unknown as UpgradeJobDto;
}

export async function getUpgradeHistory(page = 1, pageSize = 10): Promise<UpgradeHistoryDto> {
  const res = (await apiRequest(`${UPGRADE_BASE}/history?page=${page}&pageSize=${pageSize}`)) as {
    data?: UpgradeHistoryDto;
  };
  if (res?.data) return res.data;
  return res as unknown as UpgradeHistoryDto;
}

export async function probeBackendHealth(): Promise<{ ok: boolean; runtimeVersion?: string }> {
  const url = `${API_BASE_URL.replace(/\/$/, '')}/health`;
  try {
    const res = await fetch(url, { method: 'GET', cache: 'no-store' });
    if (!res.ok) return { ok: false };
    const body = (await res.json()) as { status?: string; upgrade?: { runtimeVersion?: string } };
    return {
      ok: body?.status === 'OK',
      runtimeVersion: body?.upgrade?.runtimeVersion,
    };
  } catch {
    return { ok: false };
  }
}
