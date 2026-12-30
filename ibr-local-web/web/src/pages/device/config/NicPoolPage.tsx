import { ReloadOutlined } from '@ant-design/icons';
import {
	Alert,
	App as AntApp,
	Button,
	Checkbox,
	Collapse,
	Modal,
	Space,
	Spin,
	Table,
	Tag,
	Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../../api/client';
import { BlockHeader } from '../../../components/BlockHeader';
import { Card } from '../../../components/Card';
import { ContentBlock } from '../../../components/ContentBlock';
import { PageHeader } from '../../../components/PageHeader';
import { PageStack } from '../../../components/PageStack';
import {
	buildProtectedMgmtEntries,
	findNicRoleByPci,
	pciToVbrasIfname,
	resolveProtectedMgmtPcis,
	type NicRoleRowLike,
	type PciNicBrief,
} from './nicRoleResolve';

type DataplaneOverviewEntry = {
	pci?: string;
	name?: string;
	ip?: string;
	rate?: string;
	link?: { speed_grade?: string };
};

type StatusResp = {
	pci_nics: PciNicBrief[];
	mgmt_pci: string | null;
	mgmt_pci_locked?: boolean;
	control_plane_pci?: string | null;
	mgmt_route_pcis?: string[] | null;
	session_mgmt_pcis?: string[] | null;
	session_local_ip?: string | null;
	protected_mgmt_pcis?: string[] | null;
	mgmt_separated?: boolean;
	reported_management_ip?: string | null;
	os_nic_attach_pci?: string[] | null;
	os_nic_state?: Record<string, { ipv4?: string; state?: string }>;
	net_overview?: {
		dataplane?: DataplaneOverviewEntry[];
	};
	nics_initialized?: boolean;
	nic_roles?: { roles?: NicRoleRowLike[] } | null;
};

type RemoveNicOccupation = {
	pci: string;
	ifname: string;
	in_use: boolean;
	managed_by_controller: boolean;
	subinterfaces: string[];
	reasons: string[];
};

type PoolPreviewResp = {
	ok: boolean;
	error?: string;
	current_attach_pci: string[];
	target_attach_pci: string[];
	add_pcis: string[];
	keep_pcis: string[];
	remove_pcis: string[];
	protected_mgmt_pcis: string[];
	requires_vbras_restart: boolean;
	add_requires_restart: boolean;
	remove_requires_restart: boolean;
	occupations: RemoveNicOccupation[];
	has_in_use_removals: boolean;
	config_content: string;
	preview_note: string;
	warnings: string[];
};

type NicTableRow = {
	pci: string;
	osIfname: string;
	ifname: string;
	mac: string;
	osIp: string;
	currentIp: string;
	rate: string;
	needsCleanup: boolean;
};

type ModalAction =
	| { kind: 'add'; addRows: NicTableRow[] }
	| { kind: 'remove'; targetRow: NicTableRow }
	| { kind: 'cleanup'; targetRow: NicTableRow };

const POOL_SOFT_WARN_THRESHOLD = 8;

function firstNonEmpty(xs: Array<string | undefined | null>): string {
	for (const x of xs) {
		const s = String(x ?? '').trim();
		if (s && s !== '-') return s;
	}
	return '';
}

export function NicPoolPage() {
	const { message } = AntApp.useApp();
	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [previewing, setPreviewing] = useState(false);
	const [previewTriggerPci, setPreviewTriggerPci] = useState<string | null>(null);
	const [previewMode, setPreviewMode] = useState<'add' | 'remove' | 'cleanup' | null>(null);
	const [applying, setApplying] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<StatusResp | null>(null);
	const [selectedAddPcis, setSelectedAddPcis] = useState<string[]>([]);
	const [previewOpen, setPreviewOpen] = useState(false);
	const [preview, setPreview] = useState<PoolPreviewResp | null>(null);
	const [modalAction, setModalAction] = useState<ModalAction | null>(null);
	const [forceConfirm, setForceConfirm] = useState(false);

	const applyStatus = useCallback((data: StatusResp) => {
		setStatus(data);
		setSelectedAddPcis([]);
	}, []);

	const reload = useCallback(async () => {
		setRefreshing(true);
		setError(null);
		try {
			const { data } = await api.get<StatusResp>('/status');
			applyStatus(data);
		} catch (e) {
			setError(e instanceof Error ? e.message : '加载失败');
		} finally {
			setRefreshing(false);
		}
	}, [applyStatus]);

	useEffect(() => {
		let cancelled = false;
		(async () => {
			setLoading(true);
			setError(null);
			try {
				const { data } = await api.get<StatusResp>('/status');
				if (!cancelled) applyStatus(data);
			} catch (e) {
				if (!cancelled) setError(e instanceof Error ? e.message : '加载失败');
			} finally {
				if (!cancelled) setLoading(false);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [applyStatus]);

	const mgmtPci = status?.mgmt_pci ?? null;
	const controlPlanePci = status?.control_plane_pci ?? null;
	const roles = status?.nic_roles?.roles ?? [];

	const protectedMgmtPcis = useMemo(
		() =>
			resolveProtectedMgmtPcis({
				mgmtPci,
				controlPlanePci,
				protectedMgmtPcis: status?.protected_mgmt_pcis,
			}),
		[mgmtPci, controlPlanePci, status?.protected_mgmt_pcis],
	);
	const protectedSet = useMemo(() => new Set(protectedMgmtPcis), [protectedMgmtPcis]);
	const protectedEntries = useMemo(() => buildProtectedMgmtEntries(status), [status]);

	const currentAttachList = useMemo(
		() => (status?.os_nic_attach_pci ?? []).map((x) => String(x).trim()).filter(Boolean),
		[status?.os_nic_attach_pci],
	);
	const currentAttachSet = useMemo(() => new Set(currentAttachList), [currentAttachList]);

	const dataplaneByPci = useMemo(() => {
		const map = new Map<string, DataplaneOverviewEntry>();
		for (const item of status?.net_overview?.dataplane ?? []) {
			const pci = String(item?.pci ?? '').trim();
			if (pci) map.set(pci, item);
		}
		return map;
	}, [status?.net_overview?.dataplane]);

	const currentAccessEntries = protectedEntries.filter((e) => e.isCurrentAccessOnly);
	const mgmtEntry = protectedEntries.find((e) => e.isMgmt);

	const { attachedRows, availableRows } = useMemo(() => {
		const attached: NicTableRow[] = [];
		const available: NicTableRow[] = [];
		const seen = new Set<string>();

		const toRow = (pci: string, nic?: PciNicBrief): NicTableRow => {
			const role = findNicRoleByPci(roles, pci);
			const dp = dataplaneByPci.get(pci);
			const osIfname = Array.isArray(nic?.ifnames) ? nic.ifnames.filter(Boolean).join(', ') : '';
			const ifname =
				String(dp?.name ?? '').trim() ||
				String(nic?.vpp_ifname ?? '').trim() ||
				String(role?.vbras?.name ?? '').trim() ||
				pciToVbrasIfname(pci) ||
				osIfname ||
				pci;
			const mac = firstNonEmpty([...(nic?.macs ?? []), role?.mac]) || '-';
			const driver = String(nic?.driver ?? '').trim().toLowerCase();
			const firstOsIf = Array.isArray(nic?.ifnames) ? String(nic.ifnames[0] ?? '').trim() : '';
			const osIp = firstOsIf ? String(status?.os_nic_state?.[firstOsIf]?.ipv4 ?? '').trim() : '';
			const rawIp = String(dp?.ip ?? '').trim();
			const currentIp = rawIp && rawIp !== '-' ? rawIp : '';
			const rawRate =
				(dp?.link?.speed_grade && dp.link.speed_grade !== 'unknown' ? dp.link.speed_grade : '') ||
				(dp?.rate && dp.rate !== '-' && dp.rate !== 'unknown' ? dp.rate : '');
			return {
				pci,
				osIfname: osIfname || '-',
				ifname: ifname || '-',
				mac,
				osIp,
				currentIp,
				rate: rawRate,
				needsCleanup: driver === 'vfio-pci',
			};
		};

		for (const n of status?.pci_nics ?? []) {
			const pci = String(n?.pci ?? '').trim();
			if (!pci || protectedSet.has(pci) || seen.has(pci)) continue;
			seen.add(pci);
			const row = toRow(pci, n);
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
		setPreviewing(true);
		setPreviewMode(action.kind);
		setPreviewTriggerPci(triggerPci ?? null);
		setError(null);
		setForceConfirm(false);
		try {
			const { data } = await api.post<PoolPreviewResp>('/nics/pool/preview', {
				target_pcis: targetPcis,
			});
			if (!data?.ok) throw new Error(data?.error || '预览失败');
			setPreview(data);
			setModalAction(action);
			setPreviewOpen(true);
		} catch (e) {
			const err = e as { response?: { data?: { error?: string } }; message?: string };
			const msg = err?.response?.data?.error || err?.message || '预览失败';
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

	const openRemovePreview = (row: NicTableRow) => {
		const nextTargets = currentAttachList.filter((p) => p !== row.pci);
		void openPreview(nextTargets, { kind: 'remove', targetRow: row }, row.pci);
	};

	const openCleanupPreview = (row: NicTableRow) => {
		void openPreview(currentAttachList, { kind: 'cleanup', targetRow: row }, row.pci);
	};

	const hasAnyCleanupRow = availableRows.some((r) => r.needsCleanup);

	const attachedColumns: ColumnsType<NicTableRow> = [
		{
			title: '接口名',
			dataIndex: 'ifname',
			render: (v: string) => <Typography.Text code>{v}</Typography.Text>,
		},
		{
			title: 'PCI 地址',
			dataIndex: 'pci',
			render: (v: string) => <span className="app-ui-mono">{v}</span>,
		},
		{
			title: 'MAC 地址',
			dataIndex: 'mac',
			render: (v: string) => <span className="app-ui-mono">{v}</span>,
		},
		{
			title: '当前地址',
			dataIndex: 'currentIp',
			render: (v: string) =>
				v ? (
					<span className="app-ui-mono">{v}</span>
				) : (
					<Typography.Text type="secondary">未配置</Typography.Text>
				),
		},
		{
			title: '状态',
			key: 'state',
			render: (_, row) => (
				<Space size={4} wrap>
					<Tag color="success" style={{ marginInlineEnd: 0 }}>
						已接管
					</Tag>
					{row.rate ? <Tag style={{ marginInlineEnd: 0 }}>{row.rate}</Tag> : null}
				</Space>
			),
		},
		{
			title: '操作',
			key: 'action',
			width: 120,
			render: (_, row) => (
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
	];

	const availableColumns: ColumnsType<NicTableRow> = [
		{
			title: '系统网口',
			dataIndex: 'osIfname',
			render: (v: string) => <span className="app-ui-mono">{v}</span>,
		},
		{
			title: 'PCI 地址',
			dataIndex: 'pci',
			render: (v: string) => <span className="app-ui-mono">{v}</span>,
		},
		{
			title: '接管后接口名',
			dataIndex: 'ifname',
			render: (v: string) => <Typography.Text code>{v}</Typography.Text>,
		},
		{
			title: 'MAC 地址',
			dataIndex: 'mac',
			render: (v: string) => <span className="app-ui-mono">{v}</span>,
		},
		{
			title: '当前状态',
			key: 'state',
			render: (_, row) => (
				<Space size={6} wrap>
					{row.needsCleanup ? (
						<Tag color="warning" style={{ marginInlineEnd: 0 }}>
							待清理（未接管）
						</Tag>
					) : (
						<Tag style={{ marginInlineEnd: 0 }}>系统空闲</Tag>
					)}
					{row.osIp ? (
						<Typography.Text type="secondary" className="app-ui-mono" style={{ fontSize: 12 }}>
							当前 IP: {row.osIp}
						</Typography.Text>
					) : null}
				</Space>
			),
		},
		...(hasAnyCleanupRow
			? [
					{
						title: '操作',
						key: 'cleanup',
						width: 120,
						render: (_: unknown, row: NicTableRow) =>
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

	const pageDescription =
		'将空闲物理网卡接管为设备业务接口（不限数量，无需提前区分 WAN/LAN），或将不再使用的业务网卡退回操作系统。';

	if (loading) {
		return (
			<PageStack>
				<PageHeader title="业务网卡" description={pageDescription} />
				<ContentBlock>
					<Card variant="padded">
						<Spin />
					</Card>
				</ContentBlock>
			</PageStack>
		);
	}

	if (!status) {
		return (
			<PageStack>
				<PageHeader title="业务网卡" description={pageDescription} />
				<ContentBlock>
					<Card variant="padded">
						<Typography.Paragraph type="danger" style={{ marginTop: 0 }}>
							{error ?? '无法加载状态'}
						</Typography.Paragraph>
						<Button onClick={() => window.location.reload()}>重试</Button>
					</Card>
				</ContentBlock>
			</PageStack>
		);
	}

	const inUseOccupations = (preview?.occupations ?? []).filter((o) => o.in_use);
	const canSubmitPreview = Boolean(preview && (!preview.has_in_use_removals || forceConfirm));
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
	const modalDanger = Boolean(
		isRemoveLike || preview?.requires_vbras_restart || preview?.has_in_use_removals,
	);

	const accessNames = currentAccessEntries
		.map((e) => (e.osIfname && e.osIfname !== '-' ? e.osIfname : e.pci))
		.join('、');
	const mgmtIpPlain = mgmtEntry?.ipPlain ?? '';

	const emptyAvailableText =
		currentAccessEntries.length > 0
			? `暂无其他可接管的空闲物理网卡。当前访问口（${accessNames}）已在「管理网卡」中受系统保护，如需将其作为业务网卡使用，请改用管理口地址${mgmtIpPlain ? `（${mgmtIpPlain}）` : ''}访问本页面。`
			: '暂无其他可接管的空闲物理网卡。';

	const refreshButton = (
		<Button
			icon={<ReloadOutlined spin={refreshing} />}
			onClick={() => void reload()}
			disabled={refreshing || previewing || applying}
		>
			刷新
		</Button>
	);

	return (
		<>
			<PageStack>
				<PageHeader title="业务网卡" description={pageDescription} />

				{attachedRows.length === 0 ? (
					<Alert
						type="info"
						showIcon
						message="配置引导：接管业务网卡"
						description="1. 在下方「可接管的物理网卡」中勾选用于业务转发的网卡，点击「接管所选网卡」；2. 接管完成后，请在控制器中为接口分配角色与业务（单机场景可在「设置网口IP」配置地址）。"
					/>
				) : null}

				{attachedRows.length > 0 ? (
					<ContentBlock>
						<BlockHeader
							title={`已接管的业务网卡（共 ${attachedRows.length} 块）`}
							action={refreshButton}
						/>
						<Card variant="padded">
							<Space direction="vertical" size={12} style={{ width: '100%' }}>
								<Typography.Text type="secondary" style={{ fontSize: 13 }}>
									已接管的业务网卡无需重复初始化，新增其他网卡时不会影响已有接口配置；如需释放单块网卡，可点击对应行「退回操作系统」。
								</Typography.Text>
								<Table<NicTableRow>
									rowKey="pci"
									size="small"
									pagination={false}
									dataSource={attachedRows}
									columns={attachedColumns}
								/>
							</Space>
						</Card>
					</ContentBlock>
				) : null}

				<ContentBlock>
					<BlockHeader
						title={`可接管的物理网卡（共 ${availableRows.length} 块）`}
						action={
							<Space wrap>
								{attachedRows.length === 0 ? refreshButton : null}
								{availableRows.length > 0 ? (
									<>
										<Button
											onClick={() =>
												setSelectedAddPcis(
													allAvailableSelected ? [] : availableRows.map((r) => r.pci),
												)
											}
											disabled={previewing || applying}
										>
											{allAvailableSelected ? '取消全选' : '全选'}
										</Button>
										<Button
											type="primary"
											disabled={selectedAddPcis.length === 0 || applying}
											loading={previewing && previewMode === 'add'}
											onClick={openAddPreview}
										>
											接管所选网卡
											{selectedAddPcis.length > 0 ? ` (${selectedAddPcis.length})` : ''}
										</Button>
									</>
								) : null}
							</Space>
						}
					/>
					<Card variant="padded">
						<Space direction="vertical" size={12} style={{ width: '100%' }}>
							{selectedAddPcis.length > 0 && projectedTotal >= POOL_SOFT_WARN_THRESHOLD ? (
								<Alert
									type="info"
									showIcon
									message={`接管业务网卡总数将达到 ${projectedTotal} 块`}
									description="请确认宿主机内存与转发处理资源充足。"
								/>
							) : null}

							<Table<NicTableRow>
								rowKey="pci"
								size="small"
								pagination={false}
								dataSource={availableRows}
								columns={availableColumns}
								rowSelection={
									availableRows.length > 0
										? {
												selectedRowKeys: selectedAddPcis,
												onChange: (keys) => setSelectedAddPcis(keys.map(String)),
											}
										: undefined
								}
								locale={{
									emptyText: emptyAvailableText,
								}}
							/>

							{error ? (
								<Typography.Paragraph type="danger" style={{ margin: 0 }}>
									{error}
								</Typography.Paragraph>
							) : null}
						</Space>
					</Card>
				</ContentBlock>
			</PageStack>

			<Modal
				title={modalTitle}
				open={previewOpen}
				width={680}
				okText={modalOkText}
				cancelText="取消"
				okButtonProps={{
					loading: applying,
					danger: modalDanger,
					disabled: !canSubmitPreview,
				}}
				onCancel={() => {
					setPreviewOpen(false);
					setForceConfirm(false);
					setModalAction(null);
				}}
				onOk={async () => {
					if (!preview || !canSubmitPreview || !modalAction) return;
					setApplying(true);
					setError(null);
					try {
						const { data } = await api.post<{
							ok: boolean;
							error?: string;
							vbras_restarted?: boolean;
							rebind_failed?: string[];
						}>('/nics/pool/apply', {
							target_pcis: preview.target_attach_pci,
							force_clean_in_use: preview.has_in_use_removals ? forceConfirm : false,
						});
						if (!data?.ok) throw new Error(data?.error || '操作失败');
						const finishedAction = modalAction;
						setPreviewOpen(false);
						setForceConfirm(false);
						setModalAction(null);
						const failed = Array.isArray(data.rebind_failed)
							? data.rebind_failed.filter(Boolean)
							: [];
						if (failed.length > 0) {
							message.warning(
								`操作已执行，但以下网卡退回操作系统未完全成功：${failed.join(', ')}`,
							);
						} else if (finishedAction.kind === 'add') {
							message.success(
								data.vbras_restarted
									? '已完成业务网卡接管（已重启数据转发服务并同步接口状态）'
									: '已完成业务网卡接管',
							);
						} else {
							message.success(`已将 ${finishedAction.targetRow.ifname} 退回操作系统`);
						}
						await reload();
					} catch (e) {
						const err = e as { response?: { data?: { error?: string } }; message?: string };
						const msg = err?.response?.data?.error || err?.message || '操作失败';
						setError(msg);
						message.error(msg);
					} finally {
						setApplying(false);
					}
				}}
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
												<span className="app-ui-mono">
													{row.osIfname !== '-' ? row.osIfname : row.pci}
												</span>
												{' → '}
												<Typography.Text code>{row.ifname}</Typography.Text>
												<Typography.Text type="secondary" className="app-ui-mono">
													{' '}
													（{row.pci}）
												</Typography.Text>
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
									<Typography.Text type="secondary" className="app-ui-mono">
										{' '}
										（{modalAction.targetRow.pci}）
									</Typography.Text>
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
										<pre className="app-code-block app-code-block-inset app-code-block-tall">
											{preview.config_content || '(无变更)'}
										</pre>
									),
								},
							]}
						/>

						{error ? <Alert type="error" showIcon message={error} /> : null}
					</Space>
				) : null}
			</Modal>
		</>
	);
}
