import React, { useEffect, useState } from 'react';
import { Button, Modal, Spin, Typography, message } from 'antd';
import { useNavigate } from 'react-router-dom';
import { getApiErrorMessage } from '../../../../services/api';
import {
  deleteVrInstanceOnPlatform,
  previewVrInstanceDelete,
  type VrInstanceBinder,
  type VrInstanceDeletePreview,
} from '../../../../services/vrInstanceDeleteApi';

const BINDER_LABEL: Record<VrInstanceBinder['type'], string> = {
  srv6: 'SRv6 隧道',
  ha: 'HA 组',
  ipsec: 'IPsec',
};

const IDENTITY_RESET_HINT = '删除后将清除设备注册身份，如需重新纳管请在设备端重新配置身份。';

const normalizeIsoOffset = (s: string): string => {
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) return s;
  if (/[+-]\d{4}$/.test(s)) return s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  if (/(Z|[+-]\d{2}:\d{2})$/i.test(s)) return s;
  return `${s}Z`;
};

export const formatVrDeleteDate = (v: unknown): string => {
  if (v == null || v === '') return '—';
  let raw: unknown = v;
  if (typeof v === 'object' && v !== null && '$date' in v) {
    raw = (v as { $date: unknown }).$date;
  }
  let d: Date;
  if (raw instanceof Date) {
    d = raw;
  } else if (typeof raw === 'number') {
    d = new Date(raw);
  } else {
    const s = String(raw).trim();
    if (!s) return '—';
    d = /^\d+$/.test(s) ? new Date(Number(s)) : new Date(normalizeIsoOffset(s));
  }
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
};

const fmtQuiet = (minutes?: number | null): string => {
  if (minutes == null) return '';
  if (minutes >= 24 * 60) return `${Math.floor(minutes / (24 * 60))} 天以上`;
  if (minutes >= 60) return `${Math.floor(minutes / 60)} 小时以上`;
  return `${minutes} 分钟`;
};

type Props = {
  open: boolean;
  uuid: string;
  label: string;
  onClose: () => void;
  onDeleted: () => Promise<void> | void;
};

const binderError = (
  err: unknown,
): { binders: VrInstanceBinder[]; message: string } | null => {
  const e = err as { status?: number; binders?: VrInstanceBinder[]; responseData?: { binders?: VrInstanceBinder[] } };
  const binders = e?.binders ?? e?.responseData?.binders;
  if (e?.status === 409 && Array.isArray(binders) && binders.length) {
    return { binders, message: getApiErrorMessage(err, '该实例仍被其它业务引用') };
  }
  return null;
};

const DeleteVrInstanceModal: React.FC<Props> = ({ open, uuid, label, onClose, onDeleted }) => {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [preview, setPreview] = useState<VrInstanceDeletePreview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [blockedBinders, setBlockedBinders] = useState<VrInstanceBinder[]>([]);
  /** 失联摘除的二次确认：false=说明页，true=最终确认页 */
  const [offlineConfirmed, setOfflineConfirmed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (!open || !uuid) return;
    let cancelled = false;
    setLoading(true);
    setPreview(null);
    setLoadError(null);
    setBlockedBinders([]);
    setOfflineConfirmed(false);
    previewVrInstanceDelete(uuid)
      .then((data) => {
        if (cancelled) return;
        setPreview(data);
        setBlockedBinders(data.binders || []);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const blocked = binderError(err);
        if (blocked) {
          setBlockedBinders(blocked.binders);
          setLoadError(blocked.message);
          return;
        }
        setLoadError(getApiErrorMessage(err, '暂时无法读取实例状态，请稍后重试'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, uuid, reloadTick]);

  const goBinder = (binder: VrInstanceBinder) => {
    onClose();
    navigate(binder.href);
  };

  const renderBinders = (binders: VrInstanceBinder[]) => (
    <ul style={{ paddingLeft: 18, marginBottom: 0 }}>
      {binders.map((b) => (
        <li key={`${b.type}-${b.id}`} style={{ marginBottom: 6 }}>
          <span>
            {BINDER_LABEL[b.type] || b.type}：{b.name}
            {b.detail ? `（${b.detail}）` : ''}
          </span>
          <Button type="link" size="small" onClick={() => goBinder(b)}>
            去处理
          </Button>
        </li>
      ))}
    </ul>
  );

  const handleOk = async () => {
    const offlineRemovable = Boolean(preview?.offlineRemovable);
    const sameIdentityAlive = Boolean(preview?.offlineBlockedBySameIdentity);
    const canDelete = Boolean(
      preview && !sameIdentityAlive && (offlineRemovable || preview.hasSnapshot || preview.neverConfigured),
    );
    if (!preview || blockedBinders.length || !canDelete) return;
    // 失联摘除：第一次点击只进入最终确认页
    if (offlineRemovable && !offlineConfirmed) {
      setOfflineConfirmed(true);
      return;
    }
    setSubmitting(true);
    const hideWait = message.loading({
      content: '正在删除…',
      key: 'vr_delete',
      duration: 0,
    });
    try {
      const resp = await deleteVrInstanceOnPlatform(uuid, {
        acknowledgeDrift: Boolean(preview.hasSnapshot) && !offlineRemovable,
        forceOfflineRemove: offlineRemovable,
      });
      const payload = (resp?.data ?? resp) as {
        deviceIdentityCleared?: boolean;
        registrationFinishCleared?: boolean;
        offlineReason?: string;
      };
      hideWait();
      if (offlineRemovable || payload?.offlineReason) {
        message.success({
          content: '已移除平台记录',
          key: 'vr_delete',
        });
      } else if (payload?.deviceIdentityCleared || payload?.registrationFinishCleared) {
        message.success({
          content: '已删除，并已清除设备本地注册身份',
          key: 'vr_delete',
        });
      } else {
        message.warning({
          content: '平台记录已删除，但未能清除设备本地身份，请到设备侧重置，否则设备可能以原身份重新注册。',
          key: 'vr_delete',
          duration: 8,
        });
      }
      onClose();
      await onDeleted();
    } catch (err: unknown) {
      hideWait();
      const blocked = binderError(err);
      if (blocked) {
        setBlockedBinders(blocked.binders);
        message.error(blocked.message);
        return;
      }
      const failure = err as { status?: number; reason?: string; responseData?: { reason?: string } };
      if (
        failure?.status === 409 &&
        (failure.reason ?? failure.responseData?.reason) === 'not_offline_removable'
      ) {
        message.warning('实例状态已变化，请刷新后重试。');
        setReloadTick((n) => n + 1);
        return;
      }
      message.error(getApiErrorMessage(err, '删除失败'));
      throw err;
    } finally {
      setSubmitting(false);
    }
  };

  const binders = blockedBinders.length ? blockedBinders : preview?.binders || [];
  const blocked = binders.length > 0;
  const offlineRemovable = Boolean(preview?.offlineRemovable);
  const offlineReason = preview?.offlineReason ?? null;
  const sameIdentityAlive = Boolean(preview?.offlineBlockedBySameIdentity);
  const leftover = Boolean(
    preview && !offlineRemovable && !sameIdentityAlive && !preview.hasSnapshot && !preview.neverConfigured,
  );
  const canDelete = Boolean(
    preview &&
      !sameIdentityAlive &&
      (offlineRemovable || preview.hasSnapshot || preview.neverConfigured) &&
      !blocked &&
      !loadError,
  );
  const okClosesOnly = blocked || sameIdentityAlive || leftover || Boolean(loadError);
  const conflicts = preview?.conflicts || [];
  const offlineStepTwo = Boolean(offlineRemovable && offlineConfirmed);

  return (
    <Modal
      title={okClosesOnly ? '无法删除该 IBR 实例' : '删除 IBR 实例'}
      open={open}
      onCancel={onClose}
      onOk={okClosesOnly ? onClose : handleOk}
      okText={offlineRemovable && !okClosesOnly ? (offlineStepTwo ? '确认移除' : '继续') : '确定'}
      okButtonProps={{
        danger: canDelete,
        disabled: loading,
      }}
      confirmLoading={submitting}
      cancelText="取消"
      destroyOnHidden
      width={560}
    >
      {loading ? (
        <div style={{ padding: '24px 0', textAlign: 'center' }}>
          <Spin />
        </div>
      ) : (
        <div>
          <Typography.Paragraph style={{ marginBottom: 6 }}>
            目标实例：<b>{label}</b>
          </Typography.Paragraph>
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 12 }}>
            UUID：{uuid}
            {preview?.targetCreateDate != null
              ? ` · 登记时间：${formatVrDeleteDate(preview.targetCreateDate)}`
              : ''}
          </Typography.Paragraph>
          {blocked ? (
            <>
              <Typography.Paragraph>该实例仍被其它业务引用，请先处理后再删除。</Typography.Paragraph>
              {renderBinders(binders)}
            </>
          ) : loadError ? (
            <Typography.Paragraph type="danger">{loadError}</Typography.Paragraph>
          ) : offlineRemovable && offlineReason === 'identity_replaced' ? (
            offlineStepTwo ? (
              <>
                <Typography.Paragraph>
                  请再次确认：将仅移除平台里的这条旧记录，不会操作任何设备。
                </Typography.Paragraph>
                <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                  设备当前的新身份运行不受影响。
                </Typography.Paragraph>
              </>
            ) : (
              <>
                <Typography.Paragraph>
                  检测到该设备已恢复出厂或更换身份，当前平台记录已失效。确认后仅移除平台记录，不会影响设备当前运行。
                </Typography.Paragraph>
                <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                  请核对上方 UUID 与登记时间，避免误删。
                </Typography.Paragraph>
              </>
            )
          ) : offlineRemovable ? (
            offlineStepTwo ? (
              <>
                <Typography.Paragraph>
                  请再次确认：将仅移除平台记录，设备上的配置不会被清理。
                </Typography.Paragraph>
                <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                  若设备日后带原身份重新连入，需先在设备侧重置或按当前规则重新纳管。
                </Typography.Paragraph>
              </>
            ) : preview?.deviceIdentityCheck === 'same_identity_alive' ? (
              <>
                <Typography.Paragraph>
                  该实例已失联（{fmtQuiet(preview?.quietMinutes) || '超过静默阈值'}无上报），但设备管理口仍保留原身份，可能为数据面或代理已长期停止。
                  确认后仅移除平台记录，不会操作设备。
                </Typography.Paragraph>
                <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                  设备上的配置与本地身份不会被清理；若设备日后恢复运行并带原身份重新连入，需先在设备侧重置或按当前规则重新纳管。
                </Typography.Paragraph>
              </>
            ) : (
              <>
                <Typography.Paragraph>
                  该实例已失联（{fmtQuiet(preview?.quietMinutes) || '超过静默阈值'}无上报），平台无法联系到设备。
                  确认后仅移除平台记录，不会操作设备。
                </Typography.Paragraph>
                <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                  设备上的配置不会被清理；若设备日后带原身份重新连入，需先在设备侧重置或按当前规则重新纳管。
                </Typography.Paragraph>
              </>
            )
          ) : sameIdentityAlive ? (
            <>
              <Typography.Paragraph>
                设备当前仍以该身份运行（仅控制面健康上报异常，且尚未达到失联静默阈值），为防止数据面配置残留，暂不允许强制移除。
              </Typography.Paragraph>
              <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                请先检查设备代理状态；若确认不再使用，可先恢复设备代理通信后再删除，或等待超过失联静默阈值后再执行失联摘除。
              </Typography.Paragraph>
            </>
          ) : preview?.hasSnapshot ? (
            <>
              <Typography.Paragraph>删除后设备将恢复为配置角色前的状态。</Typography.Paragraph>
              {conflicts.length > 0 ? (
                <Typography.Paragraph>当前设备配置与恢复目标不一致，确认后将覆盖。</Typography.Paragraph>
              ) : null}
              <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                {IDENTITY_RESET_HINT}
              </Typography.Paragraph>
            </>
          ) : preview?.neverConfigured ? (
            <>
              <Typography.Paragraph>该实例尚未配置角色，确认后将从列表中移除。</Typography.Paragraph>
              <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                {IDENTITY_RESET_HINT}
              </Typography.Paragraph>
            </>
          ) : (
            <>
              <Typography.Paragraph>当前无法删除该实例。</Typography.Paragraph>
              <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                请先到专家模式或设备侧清理后再试。
              </Typography.Paragraph>
            </>
          )}
        </div>
      )}
    </Modal>
  );
};

export default DeleteVrInstanceModal;
