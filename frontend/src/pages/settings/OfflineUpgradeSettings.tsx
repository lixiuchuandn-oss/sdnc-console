import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Checkbox,
  Col,
  Descriptions,
  Progress,
  Row,
  Space,
  Steps,
  Table,
  Tag,
  Upload,
} from 'antd';
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  CloudUploadOutlined,
  ExclamationCircleOutlined,
  HistoryOutlined,
  ReloadOutlined,
  RollbackOutlined,
  SyncOutlined,
  TagsOutlined,
} from '@ant-design/icons';
import PageContainer from '../../components/PageContainer';
import { useAuth } from '../../contexts/AuthContext';
import { hasPermissionForAction } from '../../utils/accessMapping';
import { sha256HexOfBlob } from '../../utils/sha256';
import {
  applyUpgradeBundle,
  completeUpgradeUpload,
  deleteUpgradeBundle,
  getUpgradeHistory,
  getUpgradeJob,
  getUpgradeStatus,
  initUpgradeUpload,
  probeBackendHealth,
  triggerUpgradeRollback,
  uploadUpgradeChunk,
  type UpgradeHistoryItemDto,
  type UpgradeJobDto,
  type UpgradePreflightReportDto,
  type UpgradeStatusDto,
} from '../../services/systemApi';

const TERMINAL_STATES = new Set(['SUCCEEDED', 'FAILED', 'ROLLED_BACK', 'ROLLBACK_FAILED']);

/** 须大于宿主机整镜像验收超时 + 自动回滚耗时，避免正常回滚期间误报 */
const UNREACHABLE_GUIDE_MS = 5 * 60 * 1000;
const UPDATER_BACKUP_ROOT = '/opt/sdnc-stack/backups';

const STATE_LABEL: Record<string, { text: string; color: string }> = {
  PENDING: { text: '等待执行', color: 'default' },
  VALIDATING: { text: '校验兼容', color: 'processing' },
  BACKING_UP: { text: '备份快照', color: 'processing' },
  APPLYING: { text: '写入/导入镜像', color: 'processing' },
  RESTARTING: { text: '重启服务', color: 'processing' },
  VERIFYING: { text: '健康验收', color: 'processing' },
  SUCCEEDED: { text: '升级成功', color: 'success' },
  FAILED: { text: '校验/执行失败', color: 'error' },
  ROLLING_BACK: { text: '自动回滚中', color: 'warning' },
  ROLLED_BACK: { text: '已回滚', color: 'warning' },
  ROLLBACK_FAILED: { text: '回滚失败', color: 'error' },
};

function formatBytes(bytes?: number): string {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

async function computeSha256Hex(blob: Blob): Promise<string | undefined> {
  try {
    return await sha256HexOfBlob(blob);
  } catch {
    return undefined;
  }
}

const OfflineUpgradeSettings: React.FC = () => {
  const { message, modal } = App.useApp();
  const { user } = useAuth();
  const perms = user?.permissions || [];
  const canRead = user?.role === 'super_admin' || hasPermissionForAction(perms, 'system.upgrade:read');
  const canWrite = user?.role === 'super_admin' || hasPermissionForAction(perms, 'system.upgrade:write');

  const [status, setStatus] = useState<UpgradeStatusDto | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [historyItems, setHistoryItems] = useState<UpgradeHistoryItemDto[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyPage, setHistoryPage] = useState(1);
  const [historyLoading, setHistoryLoading] = useState(false);

  const [wizardStep, setWizardStep] = useState<number>(0);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [uploadStageText, setUploadStageText] = useState('');
  const [preflight, setPreflight] = useState<UpgradePreflightReportDto | null>(null);
  const [ackNonRollback, setAckNonRollback] = useState(false);
  const [activeJob, setActiveJob] = useState<UpgradeJobDto | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [unreachableMs, setUnreachableMs] = useState(0);

  const pollTimerRef = useRef<number | null>(null);
  const unreachableSinceRef = useRef<number | null>(null);
  const uploadAbortRef = useRef<boolean>(false);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => stopPolling(), [stopPolling]);

  const loadHistory = useCallback(
    async (page = 1) => {
      if (!canRead) return;
      setHistoryLoading(true);
      try {
        const res = await getUpgradeHistory(page, 10);
        setHistoryItems(res.items || []);
        setHistoryTotal(res.total || 0);
        setHistoryPage(page);
      } catch {
        setHistoryItems([]);
      } finally {
        setHistoryLoading(false);
      }
    },
    [canRead],
  );

  const startJobPolling = useCallback(
    (jobId: string) => {
      stopPolling();
      unreachableSinceRef.current = null;
      setUnreachableMs(0);
      const markUnreachable = () => {
        if (unreachableSinceRef.current === null) unreachableSinceRef.current = Date.now();
        setUnreachableMs(Date.now() - unreachableSinceRef.current);
        setReconnecting(true);
        pollTimerRef.current = window.setTimeout(() => void pollOnce(), 2000);
      };
      const pollOnce = async () => {
        try {
          const health = await probeBackendHealth();
          if (!health.ok) {
            markUnreachable();
            return;
          }
          const job = await getUpgradeJob(jobId);
          unreachableSinceRef.current = null;
          setUnreachableMs(0);
          setReconnecting(false);
          setActiveJob(job);
          if (TERMINAL_STATES.has(job.state)) {
            setWizardStep(3);
            const nextStatus = await getUpgradeStatus().catch(() => null);
            if (nextStatus) setStatus(nextStatus);
            void loadHistory(1);
            return;
          }
          pollTimerRef.current = window.setTimeout(() => void pollOnce(), 1500);
        } catch {
          markUnreachable();
        }
      };
      pollTimerRef.current = window.setTimeout(() => void pollOnce(), 1000);
    },
    [loadHistory, stopPolling],
  );

  const loadStatus = useCallback(async () => {
    if (!canRead) return;
    setStatusLoading(true);
    try {
      const s = await getUpgradeStatus();
      setStatus(s);
      if (s.activeJob && !TERMINAL_STATES.has(s.activeJob.state)) {
        setActiveJob(s.activeJob);
        setWizardStep(2);
        startJobPolling(s.activeJob.jobId);
      }
    } catch (e: any) {
      message.error(e?.message || '加载升级状态失败');
    } finally {
      setStatusLoading(false);
    }
  }, [canRead, message, startJobPolling]);

  useEffect(() => {
    void loadStatus();
    void loadHistory(1);
  }, [loadStatus, loadHistory]);

  const beforeSelectFile = (file: File) => {
    if (!canWrite) {
      message.warning('无上传与应用权限');
      return Upload.LIST_IGNORE;
    }
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.zip') && !lower.endsWith('.tar.gz') && !lower.endsWith('.tgz')) {
      message.error('仅支持 .zip 或 .tar.gz 离线升级包');
      return Upload.LIST_IGNORE;
    }
    setSelectedFile(file);
    return false;
  };

  const handleUploadAndInspect = async () => {
    if (!selectedFile) {
      message.warning('请先选择离线升级包');
      return;
    }
    uploadAbortRef.current = false;
    setUploading(true);
    setUploadPercent(0);
    setUploadStageText('正在初始化分片上传...');
    try {
      const fileSha =
        selectedFile.size <= 128 * 1024 * 1024 ? await computeSha256Hex(selectedFile) : undefined;
      const chunkSize = status?.defaultChunkSizeBytes || 4 * 1024 * 1024;
      const init = await initUpgradeUpload({
        fileName: selectedFile.name,
        totalSize: selectedFile.size,
        chunkSize,
        fileSha256: fileSha,
      });

      for (let i = 0; i < init.totalChunks; i++) {
        if (uploadAbortRef.current) {
          throw new Error('已取消上传');
        }
        const start = i * init.chunkSize;
        const end = Math.min(selectedFile.size, start + init.chunkSize);
        const slice = selectedFile.slice(start, end);
        const chunkSha = await computeSha256Hex(slice);
        setUploadStageText(`正在上传分片 ${i + 1} / ${init.totalChunks} ...`);
        await uploadUpgradeChunk(init.uploadId, i, slice, chunkSha);
        setUploadPercent(Math.min(92, Math.round(((i + 1) / init.totalChunks) * 90)));
      }

      setUploadStageText('正在合并分片并执行宿主机预检与 SHA256 校验...');
      setUploadPercent(96);
      const report = await completeUpgradeUpload(init.uploadId);
      setUploadPercent(100);
      setAckNonRollback(false);
      setPreflight(report);
      setWizardStep(1);
    } catch (e: any) {
      message.error(e?.message || '上传或预检失败');
    } finally {
      setUploading(false);
      setUploadStageText('');
    }
  };

  const handleCancelPreflight = async () => {
    if (preflight?.bundleId) {
      await deleteUpgradeBundle(preflight.bundleId).catch(() => {});
    }
    setPreflight(null);
    setAckNonRollback(false);
    setSelectedFile(null);
    setUploadPercent(0);
    setWizardStep(0);
  };

  const handleConfirmApply = () => {
    if (!preflight?.bundleId || !preflight.compatible) return;
    modal.confirm({
      title: `确认应用 ${preflight.manifest.targetVersion}？`,
      icon: <ExclamationCircleOutlined />,
      content: (
        <div>
          <p>
            即将对 <strong>{preflight.manifest.components.join('、')}</strong> 执行
            {preflight.manifest.bundleType === 'hotfix' ? '持久化热补丁升级' : '整镜像升级'}。
          </p>
          <p>期间目标容器将短暂重启（约 5–15 秒），若正在进行 IBR 配置下发会被自动拦截保护。</p>
          {!preflight.manifest.rollbackSupported ? (
            <Alert type="warning" showIcon message="该版本声明不可自动回滚，请确认已完成外部备份！" />
          ) : null}
        </div>
      ),
      okText: '确认执行升级',
      cancelText: '取消',
      onOk: async () => {
        try {
          const job = await applyUpgradeBundle(preflight.bundleId);
          setActiveJob(job);
          setReconnecting(false);
          setWizardStep(2);
          startJobPolling(job.jobId);
        } catch (e: any) {
          message.error(e?.message || '触发升级失败');
        }
      },
    });
  };

  const handleTriggerRollback = () => {
    const isImageRollback = status?.rollbackMode === 'image';
    modal.confirm({
      title: isImageRollback ? '确认执行整镜像升级回滚？' : '确认回滚到上一可运行版本？',
      icon: <RollbackOutlined />,
      content: isImageRollback
        ? '宿主机将停机恢复升级前一致性的 SQLite 数据库快照（data.sqlite）、还原旧镜像 Tag 与历史热补丁快照，并按序重建受影响容器与执行健康验收。'
        : '宿主机将恢复上一版热补丁快照（或退回镜像基线），并重启受影响容器且重新执行健康验收。',
      okText: '确认回滚',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          const job = await triggerUpgradeRollback();
          setActiveJob(job);
          setPreflight(null);
          setReconnecting(false);
          setWizardStep(2);
          startJobPolling(job.jobId);
        } catch (e: any) {
          message.error(e?.message || '提交回滚失败');
        }
      },
    });
  };

  const handleHardRefresh = () => {
    const url = new URL(window.location.href);
    url.searchParams.set('_v', String(Date.now()));
    window.location.replace(url.toString());
  };

  const consoleComp = status?.components?.console;
  const csmctlComp = status?.components?.csmctl;

  const historyColumns = useMemo(
    () => [
      {
        title: '时间',
        dataIndex: 'finishedAt',
        key: 'finishedAt',
        width: 170,
        render: (v: string) => (v ? new Date(v).toLocaleString('zh-CN', { hour12: false }) : '—'),
      },
      {
        title: '动作',
        dataIndex: 'action',
        key: 'action',
        width: 80,
        render: (v: string) => <Tag color={v === 'rollback' ? 'orange' : 'blue'}>{v === 'rollback' ? '回滚' : '升级'}</Tag>,
      },
      {
        title: '组件',
        dataIndex: 'components',
        key: 'components',
        width: 150,
        render: (list: string[]) => (Array.isArray(list) && list.length ? list.join(' / ') : '—'),
      },
      {
        title: '目标版本',
        dataIndex: 'targetVersion',
        key: 'targetVersion',
        width: 180,
        render: (v: string) => v || '—',
      },
      {
        title: '状态',
        dataIndex: 'state',
        key: 'state',
        width: 110,
        render: (st: string) => {
          const meta = STATE_LABEL[st] || { text: st, color: 'default' };
          return <Tag color={meta.color}>{meta.text}</Tag>;
        },
      },
      {
        title: '操作人',
        dataIndex: 'operator',
        key: 'operator',
        width: 100,
      },
      {
        title: '备注 / 错误摘要',
        dataIndex: 'error',
        key: 'error',
        ellipsis: true,
        render: (v: string | null) => v || '成功',
      },
    ],
    [],
  );

  if (!canRead) {
    return (
      <PageContainer asCard={false} titleLevel={3}>
        <Alert type="warning" showIcon message="无权访问此页面" />
      </PageContainer>
    );
  }

  return (
    <PageContainer asCard={false} titleLevel={3}>
      <style>{`
        .offline-upgrade-settings-cards > .ant-card {
          box-shadow: 0 2px 8px rgba(0, 0, 0, 0.08);
        }
      `}</style>
      <div className="offline-upgrade-settings-cards" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <Alert
          type="info"
          showIcon
          message="容器化离线升级说明"
          description="支持 sdnc-console 与 sdnc-csmctl 双组件持久化热补丁及整镜像大版本升级（容器重建不丢失，可回滚版本失败自动恢复）。建议在业务低峰期操作；若正在执行 IBR 配置下发，升级提交将被自动保护拦截。"
        />

        {status && !status.updaterAvailable ? (
          <Alert
            type="warning"
            showIcon
            message="宿主机升级服务（sdnc-updater）尚未接通"
            description={
              <span>
                {status.updaterError || '未检测到 Unix Socket 通道。'} 请在宿主机运行{' '}
                <code>tools/sdnc-updater/install-sdnc-updater.sh</code> 安装守护服务并挂载卷后使用页面一键升级。
              </span>
            }
          />
        ) : null}

        {status?.manualRecovery ? (
          <Alert
            type="error"
            showIcon
            message={`整镜像升级 ${status.manualRecovery.targetVersion || ''}（任务 ${status.manualRecovery.jobId}）失败且不可回滚，现场待人工恢复`}
            description={
              <div>
                {status.manualRecovery.error ? <div>{status.manualRecovery.error}</div> : null}
                <div style={{ marginTop: 6 }}>
                  请在宿主机按备份目录 <code>{status.manualRecovery.backupDir}</code>（<code>env.bak</code>、
                  <code>data.sqlite</code>、<code>hotfix-snapshot/</code>）人工应急恢复；恢复 <code>.env</code>{' '}
                  前页面回滚入口保持锁定。
                </div>
              </div>
            }
          />
        ) : null}

        <Card
          loading={statusLoading}
          title={
            <span>
              <TagsOutlined style={{ marginRight: 8 }} />
              当前运行状态与双组件版本
            </span>
          }
          extra={
            <Space>
              {canWrite && status?.updaterAvailable ? (
                <Button
                  danger
                  icon={<RollbackOutlined />}
                  disabled={!status.canRollback || Boolean(activeJob && !TERMINAL_STATES.has(activeJob.state))}
                  title={status.rollbackHint || undefined}
                  onClick={handleTriggerRollback}
                >
                  回滚到上一版本
                </Button>
              ) : null}
              <Button icon={<ReloadOutlined />} onClick={() => void loadStatus()}>
                刷新
              </Button>
            </Space>
          }
        >
          <Row gutter={[16, 12]}>
            <Col xs={24} md={12}>
              <Descriptions title="sdnc-console（控制台前后端）" column={1} size="small" bordered>
                <Descriptions.Item label="基础镜像 / 版本">
                  {status?.consoleProbe.imageVersion || consoleComp?.imageVersion || '—'}
                  {consoleComp?.image ? ` (${consoleComp.image})` : ''}
                </Descriptions.Item>
                <Descriptions.Item label="当前生效热补丁">
                  {status?.consoleProbe.activeHotfixVersion ? (
                    <Tag color="green">{status.consoleProbe.activeHotfixVersion}</Tag>
                  ) : (
                    <Tag>镜像内置基线</Tag>
                  )}
                </Descriptions.Item>
                <Descriptions.Item label="前端构建时间戳">
                  {status?.consoleProbe.frontendBuildStamp?.builtAt || '—'}
                </Descriptions.Item>
                <Descriptions.Item label="容器运行态">
                  {consoleComp ? <Tag color={consoleComp.containerStatus === 'running' ? 'green' : 'red'}>{consoleComp.containerStatus}</Tag> : '本机进程'}
                </Descriptions.Item>
              </Descriptions>
            </Col>
            <Col xs={24} md={12}>
              <Descriptions title="sdnc-csmctl（IBR 控制面引擎）" column={1} size="small" bordered>
                <Descriptions.Item label="基础镜像 / 版本">
                  {csmctlComp?.imageVersion || '—'}
                  {csmctlComp?.image ? ` (${csmctlComp.image})` : ''}
                </Descriptions.Item>
                <Descriptions.Item label="当前生效热补丁">
                  {csmctlComp?.runtimeMeta?.activeHotfixVersion ? (
                    <Tag color="green">{csmctlComp.runtimeMeta.activeHotfixVersion}</Tag>
                  ) : csmctlComp?.activeHotfix?.targetVersion ? (
                    <Tag color="green">{String(csmctlComp.activeHotfix.targetVersion)}</Tag>
                  ) : (
                    <Tag>镜像内置基线</Tag>
                  )}
                </Descriptions.Item>
                <Descriptions.Item label="容器运行态">
                  {csmctlComp ? (
                    <Tag color={csmctlComp.containerStatus === 'running' ? 'green' : 'red'}>{csmctlComp.containerStatus}</Tag>
                  ) : (
                    '—'
                  )}
                </Descriptions.Item>
                <Descriptions.Item label="宿主机 Updater / 可用磁盘">
                  {status?.updaterAvailable ? (
                    <span>
                      <Tag color="green">在线 ({status.updaterVersion})</Tag> · 可用空间 {formatBytes(status.freeDiskBytes)}
                    </span>
                  ) : (
                    <Tag color="orange">未接通</Tag>
                  )}
                </Descriptions.Item>
              </Descriptions>
            </Col>
          </Row>
        </Card>

        {canWrite ? (
          <Card
            title={
              <span>
                <CloudUploadOutlined style={{ marginRight: 8 }} />
                引导式升级向导
              </span>
            }
          >
            <Steps
              current={wizardStep}
              size="small"
              style={{ marginBottom: 20 }}
              items={[
                { title: '分片上传离线包' },
                { title: '预检与确认' },
                { title: '执行与实时追踪' },
                { title: '验收结果' },
              ]}
            />

            {wizardStep === 0 ? (
              <div style={{ maxWidth: 560 }}>
                <Space direction="vertical" size="middle" style={{ width: '100%' }}>
                  <Upload
                    beforeUpload={beforeSelectFile}
                    fileList={selectedFile ? [{ uid: '-1', name: selectedFile.name, status: 'done' }] : []}
                    maxCount={1}
                    disabled={uploading || !status?.updaterAvailable}
                    onRemove={() => {
                      uploadAbortRef.current = true;
                      setSelectedFile(null);
                      setUploadPercent(0);
                    }}
                  >
                    <Button icon={<CloudUploadOutlined />} disabled={uploading || !status?.updaterAvailable}>
                      选择离线升级包（.zip / .tar.gz）
                    </Button>
                  </Upload>
                  {uploading ? (
                    <div>
                      <Progress percent={uploadPercent} status="active" />
                      <div style={{ color: '#595959', fontSize: 12 }}>{uploadStageText}</div>
                    </div>
                  ) : null}
                  <Button
                    type="primary"
                    loading={uploading}
                    disabled={!selectedFile || !status?.updaterAvailable}
                    onClick={() => void handleUploadAndInspect()}
                  >
                    上传并预检离线包
                  </Button>
                </Space>
              </div>
            ) : null}

            {wizardStep === 1 && preflight ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {!preflight.compatible ? (
                  <Alert
                    type="error"
                    showIcon
                    message="预检未通过，禁止应用该离线包"
                    description={
                      <ul style={{ margin: 0, paddingLeft: 18 }}>
                        {preflight.errors.map((err, idx) => (
                          <li key={idx}>{err}</li>
                        ))}
                      </ul>
                    }
                  />
                ) : (
                  <Alert type="success" showIcon message="预检通过：版本兼容性、依赖锁指纹与 SHA256 全部校验成功" />
                )}

                {preflight.warnings.length ? (
                  <Alert type="warning" showIcon message={preflight.warnings.join('；')} />
                ) : null}

                <Descriptions bordered size="small" column={2}>
                  <Descriptions.Item label="升级模式">
                    <Tag color={preflight.manifest.bundleType === 'image' ? 'purple' : 'blue'}>
                      {preflight.manifest.bundleType === 'hotfix' ? '持久化热补丁' : '整镜像大版本升级'}
                    </Tag>
                  </Descriptions.Item>
                  <Descriptions.Item label="覆盖组件">{preflight.manifest.components.join('、')}</Descriptions.Item>
                  <Descriptions.Item label="目标版本">{preflight.manifest.targetVersion}</Descriptions.Item>
                  <Descriptions.Item label={preflight.manifest.bundleType === 'image' ? '最低基线版本要求' : '基础版本要求'}>
                    {preflight.manifest.bundleType === 'image'
                      ? preflight.manifest.minFromVersion || preflight.manifest.baseVersion || '—'
                      : preflight.manifest.baseVersion || '—'}
                  </Descriptions.Item>
                  <Descriptions.Item label="包大小 / 可用空间（最低门槛）">
                    {formatBytes(preflight.bundleSizeBytes)} / {formatBytes(preflight.freeDiskBytes)}
                    {preflight.requiredFreeDiskBytes ? `（需 ≥ ${formatBytes(preflight.requiredFreeDiskBytes)}）` : ''}
                  </Descriptions.Item>
                  <Descriptions.Item label="Git Commit / 回滚支持">
                    {preflight.manifest.gitCommit || '—'} · {preflight.manifest.rollbackSupported ? '支持自动/手工回滚' : '不可自动回滚'}
                  </Descriptions.Item>
                  {preflight.manifest.bundleType === 'image' ? (
                    <Descriptions.Item label="目标容器镜像 Tag" span={2}>
                      {preflight.artifacts
                        .filter((a) => a.repoTag)
                        .map((a) => `${a.component}: ${a.repoTag}`)
                        .join(' ； ') || '—'}
                    </Descriptions.Item>
                  ) : null}
                  <Descriptions.Item label="更新说明" span={2}>
                    {preflight.manifest.releaseNotes || '—'}
                  </Descriptions.Item>
                </Descriptions>

                {preflight.compatible && preflight.manifest.bundleType === 'image' ? (
                  <Alert
                    type="info"
                    showIcon
                    message="整镜像升级注意事项"
                    description="先导入新镜像，此阶段控制台仍可访问；导入完成后再短暂停机冷备 SQLite 并切换容器。升级切换时将自动归档各已更新组件原有的旧基线热补丁。"
                  />
                ) : null}

                {preflight.compatible && !preflight.manifest.rollbackSupported ? (
                  <Alert
                    type="error"
                    showIcon
                    message="高风险警告：该版本包含不可逆变更，禁用自动及手工回滚！"
                    description={
                      <Checkbox checked={ackNonRollback} onChange={(e) => setAckNonRollback(e.target.checked)}>
                        我已知晓该升级不可自动回滚，并确认已完成外部备份与变更审批
                      </Checkbox>
                    }
                  />
                ) : null}

                <Space>
                  <Button onClick={() => void handleCancelPreflight()}>取消并清理临时包</Button>
                  <Button
                    type="primary"
                    disabled={!preflight.compatible || (!preflight.manifest.rollbackSupported && !ackNonRollback)}
                    onClick={handleConfirmApply}
                  >
                    确认应用升级
                  </Button>
                </Space>
              </div>
            ) : null}

            {wizardStep === 2 && activeJob ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <SyncOutlined spin />
                  <strong>当前阶段：{STATE_LABEL[activeJob.state]?.text || activeJob.state}</strong>
                  {reconnecting ? <Tag color="processing">后台重启恢复中，正在自动重连…</Tag> : null}
                </div>
                {reconnecting && unreachableMs >= UNREACHABLE_GUIDE_MS ? (
                  <Alert
                    type="error"
                    showIcon
                    message={`控制台已超过 ${Math.floor(unreachableMs / 60000)} 分钟无法连接，页面无法获取任务 ${activeJob.jobId} 的最终结果`}
                    description={
                      (activeJob.bundleType === 'image' && activeJob.rollbackSupported === false) ||
                      preflight?.manifest.rollbackSupported === false ? (
                        <div>
                          本次整镜像升级声明不可回滚，失败时宿主机不会自动恢复。请登录宿主机：查看{' '}
                          <code>{`${UPDATER_BACKUP_ROOT}/jobs/${activeJob.jobId}.json`}</code> 确认任务状态；若为{' '}
                          <code>FAILED</code>，按备份目录 <code>{`${UPDATER_BACKUP_ROOT}/${activeJob.jobId}/`}</code>（
                          <code>env.bak</code>、<code>data.sqlite</code>、<code>hotfix-snapshot/</code>）人工应急恢复。
                        </div>
                      ) : (
                        <div>
                          请登录宿主机执行 <code>journalctl -u sdnc-updater -n 200</code> 并查看{' '}
                          <code>{`${UPDATER_BACKUP_ROOT}/jobs/${activeJob.jobId}.json`}</code> 确认任务状态。
                        </div>
                      )
                    }
                  />
                ) : null}
                <Progress percent={activeJob.progress || 0} status="active" />
                <div
                  style={{
                    background: '#0f172a',
                    color: '#e2e8f0',
                    padding: 12,
                    borderRadius: 6,
                    fontFamily: 'monospace',
                    fontSize: 12,
                    maxHeight: 220,
                    overflow: 'auto',
                    whiteSpace: 'pre-wrap',
                  }}
                >
                  {(activeJob.logs || []).join('\n') || '正在等待宿主机执行日志...'}
                </div>
              </div>
            ) : null}

            {wizardStep === 3 && activeJob ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {activeJob.state === 'SUCCEEDED' ? (
                  <Alert
                    type="success"
                    showIcon
                    icon={<CheckCircleOutlined />}
                    message={`升级成功！目标版本 ${activeJob.targetVersion || ''} 已通过健康验收并生效`}
                    description="请点击下方按钮强刷浏览器以加载最新静态前端资源。"
                  />
                ) : activeJob.state === 'ROLLED_BACK' ? (
                  <Alert
                    type="warning"
                    showIcon
                    message="升级未通过健康检查，已自动回滚并恢复原可用版本"
                    description={activeJob.error || '服务已恢复可用，请检查下方日志排查失败原因。'}
                  />
                ) : (
                  <Alert
                    type="error"
                    showIcon
                    icon={<CloseCircleOutlined />}
                    message={`操作失败 (${STATE_LABEL[activeJob.state]?.text || activeJob.state})`}
                    description={
                      activeJob.bundleType === 'image' && !activeJob.rollbackSupported ? (
                        <div>
                          <div>{activeJob.error || '整镜像升级失败。'}</div>
                          <div style={{ marginTop: 6 }}>
                            人工应急恢复目录：<code>{`/opt/sdnc-stack/backups/${activeJob.jobId}/`}</code>（包含{' '}
                            <code>env.bak</code>、<code>data.sqlite</code> 与 <code>hotfix-snapshot/</code>），请勿强行降级容器。
                          </div>
                        </div>
                      ) : (
                        activeJob.error || '请查看日志或登录宿主机检查 sdnc-updater 服务日志。'
                      )
                    }
                  />
                )}

                <div
                  style={{
                    background: '#0f172a',
                    color: '#e2e8f0',
                    padding: 12,
                    borderRadius: 6,
                    fontFamily: 'monospace',
                    fontSize: 12,
                    maxHeight: 200,
                    overflow: 'auto',
                    whiteSpace: 'pre-wrap',
                  }}
                >
                  {(activeJob.logs || []).join('\n')}
                </div>

                <Space>
                  {activeJob.state === 'SUCCEEDED' || activeJob.state === 'ROLLED_BACK' ? (
                    <Button type="primary" icon={<ReloadOutlined />} onClick={handleHardRefresh}>
                      立即刷新页面
                    </Button>
                  ) : null}
                  <Button
                    onClick={() => {
                      setActiveJob(null);
                      setPreflight(null);
                      setAckNonRollback(false);
                      setSelectedFile(null);
                      setUploadPercent(0);
                      setWizardStep(0);
                    }}
                  >
                    返回上传页
                  </Button>
                </Space>
              </div>
            ) : null}
          </Card>
        ) : (
          <Alert type="warning" showIcon message="当前账号仅有查看权限，无法上传应用离线包。" />
        )}

        <Card
          title={
            <span>
              <HistoryOutlined style={{ marginRight: 8 }} />
              离线升级与回滚台账
            </span>
          }
        >
          <Table
            rowKey="jobId"
            size="small"
            loading={historyLoading}
            columns={historyColumns}
            dataSource={historyItems}
            pagination={{
              current: historyPage,
              total: historyTotal,
              pageSize: 10,
              onChange: (p) => void loadHistory(p),
            }}
          />
        </Card>
      </div>
    </PageContainer>
  );
};

export default OfflineUpgradeSettings;
