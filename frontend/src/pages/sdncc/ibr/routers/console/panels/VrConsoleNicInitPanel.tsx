import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Checkbox, Collapse, Space, Spin, Table, Tag, Typography, message } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { getApiErrorMessage } from '../../../../../../services/api';
import {
	applyIbrDeviceNicPool,
	fetchIbrDeviceStatus,
	previewIbrDeviceNicPool,
	type IbrDeviceNetEntry,
	type IbrDeviceNicPoolPreviewResult,
	type IbrDevicePciNicBrief,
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
	ifname: string;
	mac: string;
	osIp: string;
	currentIp: string;
	rate: string;
	needsCleanup: boolean;
};

type ProtectedEntry = {
	pci: string;
	osIfname: string;
	tagText: string;
	tagColor?: string;
	ip: string;
	note: string | null;
	isCurrentAccessOnly: boolean;
};

type ModalAction =
	| { kind: 'add'; addRows: NicRow[] }
	| { kind: 'remove'; targetRow: NicRow }
	| { kind: 'cleanup'; targetRow: NicRow };

const POOL_SOFT_WARN_THRESHOLD = 8;

function firstNonEmpty(xs: Array<string | undefined | null>): string {
	for (const x of xs) {
		const s = String(x ?? '').trim();
		if (s && s !== '-') return s;
	}
	return '';
}

function stripCidrMask(raw: string | null | undefined): string {
	const s = String(raw ?? '').trim();
	if (!s || s === '-') return '';
	return s.split('/')[0]?.trim() ?? '';
}

export const VrConsoleNicInitPanel: React.FC<Props> = ({ vrUuid, managementIp }) => {
	const canWrite = useIbrConsoleWritePermission('networks.vr-config:write');

	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [status, setStatus] = useState<IbrDeviceStatusResp | null>(null);
	const [selectedAddPcis, setSelectedAddPcis] = useState<string[]>([]);

	const [previewing, setPreviewing] = useState(false);
	const [previewTriggerPci, setPreviewTriggerPci] = useState<string | null>(null);
	const [previewMode, setPreviewMode] = useState<'add' | 'remove' | 'cleanup' | null>(null);
	const [applying, setApplying] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [previewOpen, setPreviewOpen] = useState(false);
	const [preview, setPreview] = useState<IbrDeviceNicPoolPreviewResult | null>(null);
	const [modalAction, setModalAction] = useState<ModalAction | null>(null);
	const [forceConfirm, setForceConfirm] = useState(false);

	const applyStatus = useCallback((data: IbrDeviceStatusResp) => {
		setStatus(data);
		setSelectedAddPcis([]);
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

	const mgmtPci = status?.mgmt_pci ? String(status.mgmt_pci).trim() : null;
	const controlPlanePci = status?.control_plane_pci ? String(status.control_plane_pci).trim() : null;
	const roles = useMemo(() => status?.nic_roles?.roles ?? [], [status?.nic_roles?.roles]);

	const protectedList = useMemo(() => {
		const s = new Set<string>();
		if (mgmtPci) s.add(mgmtPci);
		if (controlPlanePci) s.add(controlPlanePci);
		for (const p of status?.protected_mgmt_pcis ?? []) {
			const t = String(p ?? '').trim();
			if (t) s.add(t);
		}
		return Array.from(s).filter(Boolean);
	}, [mgmtPci, controlPlanePci, status?.protected_mgmt_pcis]);
	const protectedSet = useMemo(() => new Set(protectedList), [protectedList]);

	const currentAttachList = useMemo(
		() => (status?.os_nic_attach_pci ?? []).map((x) => String(x).trim()).filter(Boolean),
		[status?.os_nic_attach_pci],
	);
	const currentAttachSet = useMemo(() => new Set(currentAttachList), [currentAttachList]);

	const dataplaneByPci = useMemo(() => {
		const map = new Map<string, IbrDeviceNetEntry>();
		for (const item of status?.net_overview?.dataplane ?? []) {
			const pci = String(item?.pci ?? '').trim();
			if (pci) map.set(pci, item);
		}
		return map;
	}, [status?.net_overview?.dataplane]);

	const mgmtDisplayIp = useMemo(() => {
		if (!mgmtPci) return '';
		const nic = (status?.pci_nics ?? []).find((x) => String(x.pci ?? '').trim() === mgmtPci);
		const role = findNicRoleByPci(roles, mgmtPci);
		const osIfname = firstNonEmpty([...(nic?.ifnames ?? []), role?.os?.name]);
		const osIp = osIfname ? String(status?.os_nic_state?.[osIfname]?.ipv4 ?? '').trim() : '';
		return stripCidrMask(osIp || String(status?.reported_management_ip ?? '').trim());
	}, [mgmtPci, roles, status?.pci_nics, status?.os_nic_state, status?.reported_management_ip]);

	const protectedEntries = useMemo<ProtectedEntry[]>(() => {
		const isSeparatedMgmt = Boolean(mgmtPci && controlPlanePci && controlPlanePci !== mgmtPci);
		const rawSession = status?.session_mgmt_pcis;
		const sessionSet = new Set(
			(Array.isArray(rawSession) ? rawSession : [])
				.map((p) => String(p ?? '').trim())
				.filter(Boolean),
		);
		const rawRoutes = status?.mgmt_route_pcis;
		const routeSet = new Set(
			(Array.isArray(rawRoutes) ? rawRoutes : [])
				.map((p) => String(p ?? '').trim())
				.filter(Boolean),
		);
		return protectedList.map((pci) => {
			const nic = (status?.pci_nics ?? []).find((x) => String(x.pci ?? '').trim() === pci);
			const role = findNicRoleByPci(roles, pci);
			const osIfname = firstNonEmpty([...(nic?.ifnames ?? []), role?.os?.name]);
			const isMgmt = pci === mgmtPci;
			const isCp = pci === controlPlanePci && pci !== mgmtPci;
			const isSession = sessionSet.has(pci) && !isMgmt && !isCp;
			const isRoute = routeSet.has(pci) && !isMgmt && !isCp && !isSession;

			let ip = osIfname ? String(status?.os_nic_state?.[osIfname]?.ipv4 ?? '').trim() : '';
			if (!ip && (isMgmt || isCp)) {
				ip = String(status?.reported_management_ip ?? '').trim();
			}
			if (!ip && (isSession || (!isMgmt && !isCp && !isRoute))) {
				ip = String(status?.session_local_ip ?? '').trim();
			}
			const ipPlain = stripCidrMask(ip);

			let tagText = '当前访问口 / 系统保护';
			let tagColor: string | undefined = 'cyan';
			let note: string | null = null;
			let isCurrentAccessOnly = false;

			if (isMgmt) {
				tagText = isSeparatedMgmt ? '访问管理口' : '管理口';
				tagColor = 'blue';
			} else if (isCp) {
				tagText = '控制器通信口';
				tagColor = 'blue';
			} else if (isSession) {
				tagText = '当前访问口';
				tagColor = 'cyan';
				isCurrentAccessOnly = true;
				note = `当前会话正通过此网口${ipPlain ? `（${ipPlain}）` : ''}访问，已自动保护以防操作后失联；如需将其接管为业务网卡，请改用管理口地址${mgmtDisplayIp ? `（${mgmtDisplayIp}）` : ''}访问。`;
			} else if (isRoute) {
				tagText = '管理路由口';
				tagColor = 'purple';
				note = '已配置管理静态路由，如需释放请先删除对应路由。';
			} else {
				isCurrentAccessOnly = true;
				note = `当前会话正通过此网口${ipPlain ? `（${ipPlain}）` : ''}访问，已自动保护以防操作后失联；如需将其接管为业务网卡，请改用管理口地址${mgmtDisplayIp ? `（${mgmtDisplayIp}）` : ''}访问。`;
			}

			return { pci, osIfname, tagText, tagColor, ip, note, isCurrentAccessOnly };
		});
	}, [
		protectedList,
		mgmtPci,
		controlPlanePci,
		status?.session_mgmt_pcis,
		status?.mgmt_route_pcis,
		status?.pci_nics,
		status?.os_nic_state,
		status?.reported_management_ip,
		status?.session_local_ip,
		roles,
		mgmtDisplayIp,
	]);

	const hasCurrentAccessOnlyNic = protectedEntries.some((e) => e.isCurrentAccessOnly);

	const { attachedRows, availableRows } = useMemo(() => {
		const attached: NicRow[] = [];
		const available: NicRow[] = [];
		const seen = new Set<string>();

		const toRow = (pci: string, nic?: IbrDevicePciNicBrief): NicRow => {
			const roleRow = findNicRoleByPci(roles, pci);
			const dp = dataplaneByPci.get(pci);
			const osIfname = firstNonEmpty([...(nic?.ifnames ?? []), roleRow?.os?.name]);
			const ifname =
				String(dp?.name ?? '').trim() ||
				String(roleRow?.vbras?.name ?? '').trim() ||
				pciToVbrasIfname(pci) ||
				osIfname ||
				pci;
			const driver = String(nic?.driver ?? '').trim().toLowerCase();
			const rawIp = String(dp?.ip ?? '').trim();
			const currentIp = rawIp && rawIp !== '-' ? rawIp : '';
			const osIp = osIfname ? String(status?.os_nic_state?.[osIfname]?.ipv4 ?? '').trim() : '';
			const rate =
				(dp?.link?.speed_grade && dp.link.speed_grade !== 'unknown' ? dp.link.speed_grade : '') ||
				(dp?.rate && dp.rate !== '-' && dp.rate !== 'unknown' ? dp.rate : '');
			return {
				pci,
				osIfname: osIfname || '—',
				ifname: ifname || '—',
				mac: firstNonEmpty(nic?.macs ?? []) || '—',
				osIp,
				currentIp,
				rate,
				needsCleanup: Boolean(nic?.vpp_bound) || driver === 'vfio-pci',
			};
		};

		for (const nic of status?.pci_nics ?? []) {
			const pci = String(nic.pci ?? '').trim();
			if (!pci || protectedSet.has(pci) || seen.has(pci)) continue;
			seen.add(pci);
			const row = toRow(pci, nic);
			if (currentAttachSet.has(pci)) attached.push(row);
			else available.push(row);
		}
		for (const pci of currentAttachList) {
			if (!pci || protectedSet.has(pci) || seen.has(pci)) continue;
			seen.add(pci);
			attached.push(toRow(pci));
		}
		return { attachedRows: attached, availableRows: available };
	}, [
		status?.pci_nics,
		status?.os_nic_state,
		protectedSet,
		currentAttachSet,
		currentAttachList,
		roles,
		dataplaneByPci,
	]);

	const openPreview = async (targetPcis: string[], action: ModalAction, triggerPci?: string) => {
		if (!canWrite) return;
		setPreviewing(true);
		setPreviewMode(action.kind);
		setPreviewTriggerPci(triggerPci ?? null);
		setError(null);
		setForceConfirm(false);
		try {
			const data = await previewIbrDeviceNicPool(vrUuid, { target_pcis: targetPcis });
			if (!data?.ok) throw new Error(data?.error || '预览失败');
			setPreview(data);
			setModalAction(action);
			setPreviewOpen(true);
		} catch (e) {
			const msg = getApiErrorMessage(e, '预览失败');
			setError(msg);
			message.error(msg);
		} finally {
			setPreviewing(false);
			setPreviewMode(null);
			setPreviewTriggerPci(null);
		}
	};

	const openAddPreview = () => {
		const addRows = availableRows.filter((r) => selectedAddPcis.includes(r.pci));
		if (addRows.length === 0) return;
		const nextTargets = Array.from(new Set([...currentAttachList, ...addRows.map((r) => r.pci)]));
		void openPreview(nextTargets, { kind: 'add', addRows });
	};

	const openRemovePreview = (row: NicRow) => {
		const nextTargets = currentAttachList.filter((p) => p !== row.pci);
		void openPreview(nextTargets, { kind: 'remove', targetRow: row }, row.pci);
	};

	const openCleanupPreview = (row: NicRow) => {
		void openPreview(currentAttachList, { kind: 'cleanup', targetRow: row }, row.pci);
	};

	const confirmApply = async () => {
		if (!preview || !canWrite || !modalAction) return;
		if (preview.has_in_use_removals && !forceConfirm) {
			message.warning('请先勾选风险确认后再继续');
			return;
		}
		setApplying(true);
		setError(null);
		try {
			const data = await applyIbrDeviceNicPool(vrUuid, {
				target_pcis: preview.target_attach_pci,
				force_clean_in_use: preview.has_in_use_removals ? forceConfirm : false,
			});
			if (!data?.ok) throw new Error(data?.error || '操作失败');
			const finishedAction = modalAction;
			setPreviewOpen(false);
			setPreview(null);
			setModalAction(null);
			setForceConfirm(false);
			if (finishedAction.kind === 'add') {
				message.success(
					data.vbras_restarted
						? '已完成业务网卡接管（已重启数据转发服务并同步接口状态）'
						: '已完成业务网卡接管',
				);
			} else {
				message.success(`已将 ${finishedAction.targetRow.ifname} 退回操作系统`);
			}
			await loadStatus();
		} catch (e) {
			const msg = getApiErrorMessage(e, '操作失败');
			setError(msg);
			message.error(msg);
		} finally {
			setApplying(false);
		}
	};

	const hasAnyCleanupRow = availableRows.some((r) => r.needsCleanup);

	const attachedColumns: ColumnsType<NicRow> = [
		{
			title: '接口名',
			dataIndex: 'ifname',
			key: 'ifname',
			render: (v: string) => <Typography.Text code>{v}</Typography.Text>,
		},
		{ title: 'PCI 地址', dataIndex: 'pci', key: 'pci' },
		{ title: 'MAC 地址', dataIndex: 'mac', key: 'mac' },
		{
			title: '当前地址',
			dataIndex: 'currentIp',
			key: 'currentIp',
			render: (v: string) => v || <Typography.Text type="secondary">未配置</Typography.Text>,
		},
		{
			title: '状态',
			key: 'state',
			render: (_v, row) => (
				<Space size={4} wrap>
					<Tag color="success">已接管</Tag>
					{row.rate ? <Tag>{row.rate}</Tag> : null}
				</Space>
			),
		},
		...(canWrite
			? [
					{
						title: '操作',
						key: 'action',
						width: 120,
						render: (_v: unknown, row: NicRow) => (
							<Button
								type="link"
								danger
								size="small"
								style={{ paddingInline: 0 }}
								disabled={previewing || applying}
								loading={previewing && previewTriggerPci === row.pci}
								onClick={() => openRemovePreview(row)}
							>
								退回操作系统
							</Button>
						),
					},
				]
			: []),
	];

	const availableColumns: ColumnsType<NicRow> = [
		{ title: '系统网口', dataIndex: 'osIfname', key: 'osIfname' },
		{ title: 'PCI 地址', dataIndex: 'pci', key: 'pci' },
		{
			title: '接管后接口名',
			dataIndex: 'ifname',
			key: 'ifname',
			render: (v: string) => <Typography.Text code>{v}</Typography.Text>,
		},
		{ title: 'MAC 地址', dataIndex: 'mac', key: 'mac' },
		{
			title: '当前状态',
			key: 'state',
			render: (_v, row) => (
				<Space size={6} wrap>
					{row.needsCleanup ? (
						<Tag color="warning">待清理（未接管）</Tag>
					) : (
						<Tag>系统空闲</Tag>
					)}
					{row.osIp ? (
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							当前 IP: {row.osIp}
						</Typography.Text>
					) : null}
				</Space>
			),
		},
		...(canWrite && hasAnyCleanupRow
			? [
					{
						title: '操作',
						key: 'cleanup',
						width: 120,
						render: (_v: unknown, row: NicRow) =>
							row.needsCleanup ? (
								<Button
									type="link"
									danger
									size="small"
									style={{ paddingInline: 0 }}
									disabled={previewing || applying}
									loading={previewing && previewTriggerPci === row.pci}
									onClick={() => openCleanupPreview(row)}
								>
									退回操作系统
								</Button>
							) : null,
					},
				]
			: []),
	];

	if (!managementIp) return <VrConsoleNoDevicePanel />;

	if (loading && !status) {
		return (
			<div className="ibr-console-ops-panel">
				<div className="ibr-console-ops-loading">
					<Spin tip="加载业务网卡信息…" />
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

	const allAvailableSelected =
		availableRows.length > 0 && selectedAddPcis.length === availableRows.length;
	const projectedTotal = currentAttachList.length + selectedAddPcis.length;
	const isRemoveLike = modalAction?.kind === 'remove' || modalAction?.kind === 'cleanup';
	const modalTitle =
		modalAction?.kind === 'add'
			? '确认接管业务网卡'
			: modalAction?.kind === 'remove'
				? '确认将业务网卡退回操作系统'
				: '确认将该网卡退回操作系统';
	const modalOkText = isRemoveLike
		? '确认退回操作系统'
		: preview?.requires_vbras_restart
			? '确认接管并重启转发服务'
			: '确认接管';

	return (
		<div className="ibr-console-ops-panel">
			{attachedRows.length === 0 ? (
				<Alert
					type="info"
					showIcon
					style={{ marginBottom: 12 }}
					message="配置引导：接管业务网卡"
					description="1. 在下方「可接管的物理网卡」中勾选用于业务转发的网卡，点击「接管所选网卡」；2. 接管完成后，请在控制器中为接口分配角色与业务（单机场景可在「设定网卡」配置地址）。"
				/>
			) : null}

			<div className="ibr-console-ops-section">
				<div className="ibr-console-ops-section-head">
					<Typography.Text className="ibr-console-ops-section-title">管理网卡（系统自动保护）</Typography.Text>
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
					<Space direction="vertical" size={8} style={{ width: '100%' }}>
						{protectedEntries.length > 0 ? (
							protectedEntries.map((entry) => (
								<div key={entry.pci}>
									<Space size={8} wrap>
										<Tag color={entry.tagColor}>{entry.tagText}</Tag>
										<Typography.Text>
											{entry.osIfname ? `${entry.osIfname} · ` : ''}
											{entry.pci}
										</Typography.Text>
										{entry.ip ? (
											<Typography.Text type="secondary">（{entry.ip}）</Typography.Text>
										) : null}
									</Space>
									{entry.note ? (
										<Typography.Paragraph
											type="secondary"
											style={{ margin: '4px 0 0 0', fontSize: 12 }}
										>
											{entry.note}
										</Typography.Paragraph>
									) : null}
								</div>
							))
						) : (
							<Typography.Text type="secondary">—</Typography.Text>
						)}
					</Space>
				</div>
			</div>

			{attachedRows.length > 0 ? (
				<div className="ibr-console-ops-section">
					<div className="ibr-console-ops-section-head">
						<Typography.Text className="ibr-console-ops-section-title">
							已接管的业务网卡（共 {attachedRows.length} 块）
						</Typography.Text>
					</div>
					<div className="ibr-console-ops-card">
						<Typography.Paragraph type="secondary" style={{ marginTop: 0, marginBottom: 12, fontSize: 13 }}>
							已接管的业务网卡无需重复初始化，新增其他网卡时不会影响已有接口配置；如需释放单块网卡，可点击对应行「退回操作系统」。
						</Typography.Paragraph>
						<Table
							size="small"
							rowKey="pci"
							pagination={false}
							columns={attachedColumns}
							dataSource={attachedRows}
						/>
					</div>
				</div>
			) : null}

			<div className="ibr-console-ops-section">
				<div className="ibr-console-ops-section-head">
					<Typography.Text className="ibr-console-ops-section-title">
						可接管的物理网卡（共 {availableRows.length} 块）
					</Typography.Text>
					{canWrite && availableRows.length > 0 ? (
						<Space size={8} wrap>
							<Button
								size="small"
								disabled={previewing || applying}
								onClick={() =>
									setSelectedAddPcis(
										allAvailableSelected ? [] : availableRows.map((r) => r.pci),
									)
								}
							>
								{allAvailableSelected ? '取消全选' : '全选'}
							</Button>
							<Button
								type="primary"
								loading={previewing && previewMode === 'add'}
								disabled={selectedAddPcis.length === 0 || applying || refreshing}
								onClick={openAddPreview}
							>
								接管所选网卡
								{selectedAddPcis.length > 0 ? ` (${selectedAddPcis.length})` : ''}
							</Button>
						</Space>
					) : null}
				</div>
				<div className="ibr-console-ops-card">
					{selectedAddPcis.length > 0 && projectedTotal >= POOL_SOFT_WARN_THRESHOLD ? (
						<Alert
							type="info"
							showIcon
							style={{ marginBottom: 12 }}
							message={`接管业务网卡总数将达到 ${projectedTotal} 块，请确认宿主机内存与转发处理资源充足。`}
						/>
					) : null}
					<Table
						size="small"
						rowKey="pci"
						pagination={false}
						columns={availableColumns}
						dataSource={availableRows}
						rowSelection={
							canWrite && availableRows.length > 0
								? {
										selectedRowKeys: selectedAddPcis,
										onChange: (keys) => setSelectedAddPcis(keys.map(String)),
									}
								: undefined
						}
						locale={{
							emptyText: hasCurrentAccessOnlyNic
								? '暂无其他可接管的空闲物理网卡。当前访问口已受系统保护，如需将其作为业务网卡使用，请改用管理口地址访问。'
								: '暂无其他可接管的空闲物理网卡。',
						}}
					/>
					{error ? (
						<Typography.Paragraph type="danger" className="ibr-console-ops-error" style={{ marginTop: 12 }}>
							{error}
						</Typography.Paragraph>
					) : null}
				</div>
			</div>

			<ConsoleOpsModal
				title={modalTitle}
				open={previewOpen}
				width={680}
				okText={modalOkText}
				cancelText="取消"
				onCancel={() => {
					setPreviewOpen(false);
					setForceConfirm(false);
					setModalAction(null);
				}}
				onOk={() => void confirmApply()}
				okButtonProps={{
					loading: applying,
					danger: Boolean(
						isRemoveLike || preview?.requires_vbras_restart || preview?.has_in_use_removals,
					),
					disabled: Boolean(preview?.has_in_use_removals && !forceConfirm),
				}}
				destroyOnClose
			>
				{preview && modalAction ? (
					<Space direction="vertical" size={12} style={{ width: '100%' }}>
						{modalAction.kind === 'add' ? (
							<>
								<div>
									<Typography.Text strong>本次新增接管的网卡：</Typography.Text>
									<ul style={{ margin: '6px 0 0 0', paddingLeft: 18 }}>
										{modalAction.addRows.map((row) => (
											<li key={row.pci}>
												{row.osIfname !== '—' ? row.osIfname : row.pci}
												{' → '}
												<Typography.Text code>{row.ifname}</Typography.Text>
												<Typography.Text type="secondary">（{row.pci}）</Typography.Text>
											</li>
										))}
									</ul>
								</div>

								{preview.requires_vbras_restart ? (
									<Alert
										type="warning"
										showIcon
										message="接管新网卡需要短暂重启数据转发服务，期间设备业务流量将短时中断，完成后自动恢复。"
									/>
								) : (
									<Alert
										type="success"
										showIcon
										message="本次变更支持热生效，无需重启数据转发服务。"
									/>
								)}

								{preview.remove_pcis.length > 0 ? (
									<Alert
										type="warning"
										showIcon
										message={`检测到未纳管的残留绑定网卡（${preview.remove_pcis.join(', ')}），本次操作将一并退回操作系统。`}
									/>
								) : null}
							</>
						) : (
							<>
								<div>
									<Typography.Text strong>待退回网卡：</Typography.Text>
									<Typography.Text code>{modalAction.targetRow.ifname}</Typography.Text>
									<Typography.Text type="secondary">（{modalAction.targetRow.pci}）</Typography.Text>
								</div>

								<Typography.Text type="secondary">
									仅移出该网卡并退回操作系统，不会重置设备注册身份、管理口或其他已接管业务网卡。
								</Typography.Text>

								{preview.requires_vbras_restart ? (
									<Alert
										type="warning"
										showIcon
										message="退回网卡需要短暂重启数据转发服务，期间设备业务流量将短时中断，完成后自动恢复。"
									/>
								) : null}

								{preview.target_attach_pci.length === 0 ? (
									<Alert
										type="info"
										showIcon
										message="移出后本设备将暂无已接管业务网卡，后续可随时在下方重新接管。"
									/>
								) : null}

							</>
						)}

						{preview.has_in_use_removals ? (() => {
							const inUseOccupations = preview.occupations.filter((o) => o.in_use);
							const hasSub = inUseOccupations.some((o) => o.subinterfaces.length > 0);
							const hasCtrl = inUseOccupations.some((o) => o.managed_by_controller);
							return (
								<Alert
									type="error"
									showIcon
									message="该接口存在活跃业务配置，退回后将导致相关业务中断"
									description={
										<Space direction="vertical" size={8} style={{ width: '100%' }}>
											<Typography.Text>
												{`操作将清除该接口${hasSub ? '及其子接口' : ''}的业务配置${hasCtrl ? '，请同步在控制器中解除该接口的角色或隧道绑定' : ''}；具体配置可在下方「查看底层配置变更详情」核对。`}
											</Typography.Text>
											<Checkbox
												checked={forceConfirm}
												onChange={(e) => setForceConfirm(e.target.checked)}
											>
												<Typography.Text type="danger" strong>
													{`我已确认业务中断风险，同意清除该接口${hasSub ? '（含子接口）' : ''}配置并将其退回操作系统`}
												</Typography.Text>
											</Checkbox>
										</Space>
									}
								/>
							);
						})() : null}

						<Collapse
							ghost
							size="small"
							items={[
								{
									key: 'diff',
									label: '查看底层配置变更详情',
									children: (
										<pre className="ibr-console-ops-pre ibr-console-ops-pre--scroll ibr-console-ops-pre--drawer">
											{preview.config_content || '(无配置变更)'}
										</pre>
									),
								},
							]}
						/>
						{error ? <Alert type="error" showIcon message={error} /> : null}
					</Space>
				) : null}
			</ConsoleOpsModal>
		</div>
	);
};
