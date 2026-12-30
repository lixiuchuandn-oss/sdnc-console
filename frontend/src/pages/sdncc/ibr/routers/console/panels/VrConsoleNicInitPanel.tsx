import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Checkbox, Space, Spin, Table, Tag, Typography, message } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { getApiErrorMessage } from '../../../../../../services/api';
import {
	applyIbrDeviceNicPool,
	fetchIbrDeviceStatus,
	previewIbrDeviceNicPool,
	type IbrDeviceNicPoolPreviewResult,
	type IbrDeviceStatusResp,
} from '../../../../../../services/ibrDeviceOpsApi';
import { useIbrConsoleWritePermission } from '../lib/useIbrConsoleWritePermission';
import { findNicRoleByPci, pciToVbrasIfname } from '../lib/nicRoleResolve';
import { ConsoleOpsModal } from '../lib/forwardPanelUi';
import { VrConsoleNoDevicePanel } from './VrConsoleNoDevicePanel';

type Props = {
	vrUuid: string;
	managementIp: string;
};

type NicRow = {
	pci: string;
	osIfname: string;
	vppIfname: string;
	mac: string;
	driver: string;
	currentlyAttached: boolean;
	currentlyVfio: boolean;
};

const POOL_SOFT_WARN_THRESHOLD = 8;

export const VrConsoleNicInitPanel: React.FC<Props> = ({ vrUuid, managementIp }) => {
	const canWrite = useIbrConsoleWritePermission('networks.vr-config:write');

	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [status, setStatus] = useState<IbrDeviceStatusResp | null>(null);
	const [selectedPcis, setSelectedPcis] = useState<string[]>([]);

	const [previewing, setPreviewing] = useState(false);
	const [applying, setApplying] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [previewOpen, setPreviewOpen] = useState(false);
	const [preview, setPreview] = useState<IbrDeviceNicPoolPreviewResult | null>(null);
	const [forceConfirm, setForceConfirm] = useState(false);

	const applyStatus = useCallback((data: IbrDeviceStatusResp) => {
		setStatus(data);
		const attach = Array.isArray(data.os_nic_attach_pci)
			? data.os_nic_attach_pci.map((x) => String(x).trim()).filter(Boolean)
			: [];
		setSelectedPcis(attach);
	}, []);

	const loadStatus = useCallback(async () => {
		setRefreshing(true);
		setLoadError(null);
		try {
			const data = await fetchIbrDeviceStatus(vrUuid, { skipCache: true });
			applyStatus(data);
		} catch (e) {
			setLoadError(getApiErrorMessage(e, '加载设备状态失败'));
		} finally {
			setLoading(false);
			setRefreshing(false);
		}
	}, [vrUuid, applyStatus]);

	useEffect(() => {
		setLoading(true);
		void loadStatus();
	}, [loadStatus]);

	const protectedSet = useMemo(() => {
		const s = new Set<string>();
		for (const p of status?.protected_mgmt_pcis ?? []) {
			const t = String(p ?? '').trim();
			if (t) s.add(t);
		}
		if (status?.mgmt_pci) s.add(String(status.mgmt_pci).trim());
		if (status?.control_plane_pci) s.add(String(status.control_plane_pci).trim());
		return s;
	}, [status]);

	const currentAttachSet = useMemo(
		() =>
			new Set(
				(status?.os_nic_attach_pci ?? []).map((x) => String(x).trim()).filter(Boolean),
			),
		[status],
	);

	const businessRows = useMemo((): NicRow[] => {
		const roles = status?.nic_roles?.roles ?? [];
		return (status?.pci_nics ?? [])
			.map((nic) => {
				const pci = String(nic.pci ?? '').trim();
				if (!pci || protectedSet.has(pci)) return null;
				const roleRow = findNicRoleByPci(roles, pci);
				const osIfname = String(nic.ifnames?.[0] ?? roleRow?.os?.name ?? '').trim();
				const vppIfname = String(roleRow?.vbras?.name ?? pciToVbrasIfname(pci)).trim();
				const driver = String(nic.driver ?? '').trim();
				return {
					pci,
					osIfname,
					vppIfname,
					mac: String(nic.macs?.[0] ?? '').trim(),
					driver,
					currentlyAttached: currentAttachSet.has(pci),
					currentlyVfio: Boolean(nic.vpp_bound) || driver.toLowerCase() === 'vfio-pci',
				};
			})
			.filter((x): x is NicRow => Boolean(x));
	}, [status, protectedSet, currentAttachSet]);

	const protectedList = useMemo(() => Array.from(protectedSet).filter(Boolean), [protectedSet]);

	const handlePreview = async () => {
		if (!canWrite) return;
		setPreviewing(true);
		setError(null);
		setForceConfirm(false);
		try {
			const data = await previewIbrDeviceNicPool(vrUuid, { target_pcis: selectedPcis });
			if (!data?.ok) throw new Error(data?.error || '预览失败');
			setPreview(data);
			setPreviewOpen(true);
		} catch (e) {
			setError(getApiErrorMessage(e, '预览失败'));
		} finally {
			setPreviewing(false);
		}
	};

	const confirmApply = async () => {
		if (!preview || !canWrite) return;
		if (preview.has_in_use_removals && !forceConfirm) {
			message.warning('请先勾选风险确认，再强制清理占用配置并移除');
			return;
		}
		setApplying(true);
		setError(null);
		try {
			const data = await applyIbrDeviceNicPool(vrUuid, {
				target_pcis: preview.target_attach_pci,
				force_clean_in_use: preview.has_in_use_removals ? forceConfirm : false,
			});
			if (!data?.ok) throw new Error(data?.error || '应用失败');
			setPreviewOpen(false);
			setPreview(null);
			setForceConfirm(false);
			message.success(data.vbras_restarted ? '业务网卡池已对齐（已重启 VBRAS）' : '业务网卡池已对齐');
			await loadStatus();
		} catch (e) {
			const msg = getApiErrorMessage(e, '应用失败');
			setError(msg);
			message.error(msg);
		} finally {
			setApplying(false);
		}
	};

	const columns: ColumnsType<NicRow> = [
		{ title: 'PCI', dataIndex: 'pci', key: 'pci' },
		{
			title: '接口名',
			key: 'ifname',
			render: (_v, row) => row.vppIfname || row.osIfname || '—',
		},
		{
			title: '驱动 / 当前归属',
			key: 'driver',
			render: (_v, row) => (
				<Space size={4} wrap>
					<Tag color={row.currentlyAttached ? 'green' : 'default'}>
						{row.currentlyAttached ? '在池 (VPP)' : 'OS'}
					</Tag>
					{row.driver ? <Tag>{row.driver}</Tag> : null}
				</Space>
			),
		},
		{ title: 'MAC', dataIndex: 'mac', key: 'mac', render: (v: string) => v || '—' },
	];

	if (!managementIp) return <VrConsoleNoDevicePanel />;

	if (loading && !status) {
		return (
			<div className="ibr-console-ops-panel">
				<div className="ibr-console-ops-loading">
					<Spin tip="加载业务网卡池…" />
				</div>
			</div>
		);
	}

	if (!status) {
		return (
			<div className="ibr-console-ops-panel">
				<div className="ibr-console-ops-section">
					<Typography.Paragraph type="danger" className="ibr-console-ops-error">
						{loadError ?? '无法加载状态'}
					</Typography.Paragraph>
					<Button onClick={() => void loadStatus()}>重试</Button>
				</div>
			</div>
		);
	}

	return (
		<div className="ibr-console-ops-panel">
			<div className="ibr-console-ops-section">
				<div className="ibr-console-ops-section-head">
					<Typography.Text className="ibr-console-ops-section-title">受保护管理面网卡（OS）</Typography.Text>
					<Button
						type="text"
						className="ibr-console-ops-text-btn"
						icon={<ReloadOutlined spin={refreshing} />}
						onClick={() => void loadStatus()}
						disabled={refreshing || previewing || applying}
					>
						刷新
					</Button>
				</div>
				<div className="ibr-console-ops-card">
					<Space size={8} wrap>
						{protectedList.length > 0 ? (
							protectedList.map((pci) => (
								<Tag key={pci} color="blue">
									{pci}
									{pci === status.mgmt_pci ? '（访问管理口）' : ''}
									{pci === status.control_plane_pci && pci !== status.mgmt_pci ? '（控制面出口）' : ''}
								</Tag>
							))
						) : (
							<Typography.Text type="secondary">—</Typography.Text>
						)}
					</Space>
				</div>
			</div>

			<div className="ibr-console-ops-section">
				<div className="ibr-console-ops-section-head">
					<Typography.Text className="ibr-console-ops-section-title">
						VPP 业务网卡池（已选 {selectedPcis.length} / {businessRows.length}）
					</Typography.Text>
					{canWrite ? (
						<Space size={8} wrap>
							<Button
								size="small"
								disabled={businessRows.length === 0 || previewing || applying}
								onClick={() => setSelectedPcis(businessRows.map((r) => r.pci))}
							>
								全选全部
							</Button>
							<Button
								size="small"
								disabled={selectedPcis.length === 0 || previewing || applying}
								onClick={() => setSelectedPcis([])}
							>
								清空
							</Button>
							<Button
								type="primary"
								loading={previewing}
								disabled={applying || refreshing}
								onClick={() => void handlePreview()}
							>
								预览并应用
							</Button>
						</Space>
					) : null}
				</div>
				<div className="ibr-console-ops-card">
					{selectedPcis.length >= POOL_SOFT_WARN_THRESHOLD ? (
						<Alert
							type="warning"
							showIcon
							style={{ marginBottom: 12 }}
							message={`已选 ${selectedPcis.length} 块业务口（≥ ${POOL_SOFT_WARN_THRESHOLD} 块），请核对 DPDK 大页内存与 VPP worker 核数。`}
						/>
					) : null}
					{selectedPcis.length === 0 ? (
						<Alert
							type="info"
							showIcon
							style={{ marginBottom: 12 }}
							message="当前目标业务口池为空：应用后将释放全部业务口并退回 OS（保留设备身份与管理面）。"
						/>
					) : null}
					<Table
						size="small"
						rowKey="pci"
						pagination={false}
						columns={columns}
						dataSource={businessRows}
						rowSelection={
							canWrite
								? {
										selectedRowKeys: selectedPcis,
										onChange: (keys) => setSelectedPcis(keys.map(String)),
									}
								: undefined
						}
					/>
					{error ? (
						<Typography.Paragraph type="danger" className="ibr-console-ops-error" style={{ marginTop: 12 }}>
							{error}
						</Typography.Paragraph>
					) : null}
				</div>
			</div>

			<ConsoleOpsModal
				title="业务网卡池变更预览"
				open={previewOpen}
				width={700}
				okText={preview?.requires_vbras_restart ? '确认应用并重启 VBRAS' : '确认应用'}
				cancelText="取消"
				onCancel={() => {
					setPreviewOpen(false);
					setForceConfirm(false);
				}}
				onOk={() => void confirmApply()}
				okButtonProps={{
					loading: applying,
					danger: Boolean(preview?.requires_vbras_restart || preview?.has_in_use_removals),
					disabled: Boolean(preview?.has_in_use_removals && !forceConfirm),
				}}
				destroyOnClose
			>
				{preview ? (
					<Space direction="vertical" size={12} style={{ width: '100%' }}>
						<Typography.Text>{preview.preview_note}</Typography.Text>
						{preview.warnings.map((w, idx) => (
							<Alert key={idx} type="warning" showIcon message={w} />
						))}
						{preview.has_in_use_removals ? (
							<Alert
								type="error"
								showIcon
								message="待移除业务口命中活跃配置或控制器引用"
								description={
									<div>
										{preview.occupations
											.filter((o) => o.in_use)
											.map((o) => (
												<div key={o.pci} style={{ marginBottom: 6 }}>
													<strong>
														{o.ifname} ({o.pci})
													</strong>
													：{o.reasons.join('；')}
													{o.subinterfaces.length > 0 ? (
														<div>连带子接口：{o.subinterfaces.join(', ')}</div>
													) : null}
												</div>
											))}
										<Checkbox
											checked={forceConfirm}
											onChange={(e) => setForceConfirm(e.target.checked)}
											style={{ marginTop: 8 }}
										>
											我已知晓风险，确认强制清理上述接口及子接口配置并退回 OS（若含控制器 .bak 引用，请同步在 SDNC 侧解绑）
										</Checkbox>
									</div>
								}
							/>
						) : null}
						<pre className="ibr-console-ops-pre ibr-console-ops-pre--scroll ibr-console-ops-pre--drawer">
							{preview.config_content || '(无配置变更)'}
						</pre>
						{error ? <Alert type="error" showIcon message={error} /> : null}
					</Space>
				) : null}
			</ConsoleOpsModal>
		</div>
	);
};
