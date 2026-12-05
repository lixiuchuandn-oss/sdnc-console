import { apiRequest, apiDelete } from './api';

export type VrInstanceBinder = {
  type: 'srv6' | 'ha' | 'ipsec';
  id: string;
  name: string;
  href: string;
  detail?: string;
};

export type VrInstanceDeleteConflict = {
  kind?: string;
  key?: string;
  message: string;
};

export type VrOfflineRemoveReason = 'identity_replaced' | 'quiet_timeout';

export type VrDeviceIdentityCheck =
  | 'replaced'
  | 'same_identity_alive'
  | 'unreachable'
  | 'no_mgmt_ip'
  | 'unsupported';

export type VrInstanceDeletePreview = {
  uuid: string;
  binders: VrInstanceBinder[];
  hasSnapshot: boolean;
  /** R1.2 失联/出厂残留摘除：只摘平台记录，不碰设备，见 docs/ibr-orphan-instance-removal.md */
  offlineRemovable?: boolean;
  offlineReason?: VrOfflineRemoveReason | null;
  deviceIdentityCheck?: VrDeviceIdentityCheck | null;
  offlineBlockedBySameIdentity?: boolean;
  quietMinutes?: number | null;
  targetCreateDate?: unknown;
  vr3UpdateDate?: unknown;
  neverConfigured: boolean;
  deviceReverted: boolean;
  conflicts: VrInstanceDeleteConflict[];
  applied?: string | null;
};

export const previewVrInstanceDelete = async (uuid: string): Promise<VrInstanceDeletePreview> => {
  const u = String(uuid || '').trim();
  if (!u) throw new Error('缺少 uuid');
  const json = await apiRequest(`/api/vr-instances/${encodeURIComponent(u)}/delete-preview`, {
    skipCache: true,
    enableRetry: false,
  });
  return (json?.data ?? json) as VrInstanceDeletePreview;
};

/** 平台删除收口：常规删除回退 applied 后注销并清除设备身份；失联摘除仅由后端判定放行。 */
export const deleteVrInstanceOnPlatform = async (
  uuid: string,
  options?: { acknowledgeDrift?: boolean; forceOfflineRemove?: boolean },
) => {
  const u = String(uuid || '').trim();
  if (!u) throw new Error('缺少 uuid');
  return await apiDelete(
    `/api/vr-instances/${encodeURIComponent(u)}`,
    {
      acknowledgeDrift: Boolean(options?.acknowledgeDrift),
      ...(options?.forceOfflineRemove ? { forceOfflineRemove: true } : {}),
    },
    { enableRetry: false },
  );
};
