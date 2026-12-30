import { Alert, App as AntApp, Button, Checkbox, Modal, Space, Spin, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../../api/client';
import { BlockHeader } from '../../../components/BlockHeader';
import { Card } from '../../../components/Card';
import { ContentBlock } from '../../../components/ContentBlock';
import { PageHeader } from '../../../components/PageHeader';
import { PageStack } from '../../../components/PageStack';
import {
	findNicRoleByPci,
	formatPciNicSelectLabel,
	pciToVbrasIfname,
	resolveProtectedMgmtPcis,
	type NicRoleRowLike,
	type PciNicBrief,
} from './nicRoleResolve';

type StatusResp = {
	pci_nics: PciNicBrief[];
	mgmt_pci: string | null;
	mgmt_pci_locked?: boolean;
	control_plane_pci?: string | null;
	mgmt_route_pcis?: string[] | null;
	protected_mgmt_pcis?: string[] | null;
	mgmt_separated?: boolean;
	reported_management_ip?: string | null;
	os_nic_attach_pci?: string[] | null;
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
	displayIfname: string;
	osIfname: string;
	vppIfname: string;
	mac: string;
	driver: string;
	currentlyAttached: boolean;
	currentlyVfio: boolean;
};

const POOL_SOFT_WARN_THRESHOLD = 8;

export function NicPoolPage() {
	const { message } = AntApp.useApp();
	const [loading, setLoading] = useState(true);
	const [previewing, setPreviewing] = useState(false);
	const [applying, setApplying] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<StatusResp | null>(null);
	const [selectedPcis, setSelectedPcis] = useState<string[]>([]);
	const [previewOpen, setPreviewOpen] = useState(false);
	const [preview, setPreview] = useState<PoolPreviewResp | null>(null);
	const [forceConfirm, setForceConfirm] = useState(false);

	const applyStatus = useCallback((data: StatusResp) => {
		setStatus(data);
		const attach = Array.isArray(data.os_nic_attach_pci)
			? data.os_nic_attach_pci.map((x) => String(x).trim()).filter(Boolean)
			: [];
		setSelectedPcis(attach);
	}, []);

	const reload = useCallback(async () => {
		const { data } = await api.get<StatusResp>('/status');
		applyStatus(data);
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
	const routeProtectedExtraPcis = useMemo(
		() =>
			(Array.isArray(status?.mgmt_route_pcis) ? status.mgmt_route_pcis : []).filter(
				(p) => Boolean(p) && p !== mgmtPci && p !== controlPlanePci,
			),
		[status?.mgmt_route_pcis, mgmtPci, controlPlanePci],
	);
	const roles = status?.nic_roles?.roles ?? [];

	const labelForPci = useCallback(
		(pci: string | null | undefined) => {
			const p = String(pci ?? '').trim();
			if (!p) return '-';
			const nic = (status?.pci_nics ?? []).find((x) => String(x.pci ?? '').trim() === p);
			return formatPciNicSelectLabel(nic ?? { pci: p }, findNicRoleByPci(roles, p));
		},
		[status, roles],
	);

	const currentAttachSet = useMemo(
		() =>
			new Set(
				(status?.os_nic_attach_pci ?? []).map((x) => String(x).trim()).filter(Boolean),
			),
		[status?.os_nic_attach_pci],
	);

	const candidateRows = useMemo<NicTableRow[]>(() => {
		const out: NicTableRow[] = [];
		for (const n of status?.pci_nics ?? []) {
			const pci = String(n?.pci ?? '').trim();
			if (!pci || protectedSet.has(pci)) continue;
			const role = findNicRoleByPci(roles, pci);
			const osIfname = Array.isArray(n.ifnames) ? n.ifnames.filter(Boolean).join(', ') : '';
			const vppIfname =
				String(n.vpp_ifname ?? '').trim() ||
				String(role?.vbras?.name ?? '').trim() ||
				pciToVbrasIfname(pci);
			const mac =
				(Array.isArray(n.macs) ? n.macs.find((m) => m && m !== '-') : '') ||
				(role?.mac && role.mac !== '-' ? role.mac : '') ||
				'-';
			const driver = String(n.driver ?? '').trim() || '-';
			const currentlyVfio = driver.toLowerCase() === 'vfio-pci';
			out.push({
				pci,
				displayIfname: vppIfname || osIfname || pci,
				osIfname: osIfname || '-',
				vppIfname: vppIfname || '-',
				mac,
				driver,
				currentlyAttached: currentAttachSet.has(pci),
				currentlyVfio,
			});
		}
		return out;
	}, [status?.pci_nics, protectedSet, roles, currentAttachSet]);

	const openPreview = async () => {
		setPreviewing(true);
		setError(null);
		setForceConfirm(false);
		try {
			const { data } = await api.post<PoolPreviewResp>('/nics/pool/preview', {
				target_pcis: selectedPcis,
			});
			if (!data?.ok) throw new Error(data?.error || '预览失败');
			setPreview(data);
			setPreviewOpen(true);
		} catch (e) {
			const err = e as { response?: { data?: { error?: string } }; message?: string };
			setError(err?.response?.data?.error || err?.message || '预览失败');
		} finally {
			setPreviewing(false);
		}
	};

	const columns: ColumnsType<NicTableRow> = [
		{
			title: 'VPP 接口名',
			dataIndex: 'vppIfname',
			render: (v: string) => <Typography.Text code>{v}</Typography.Text>,
		},
		{
			title: 'PCI 地址',
			dataIndex: 'pci',
			render: (v: string) => <span className="app-ui-mono">{v}</span>,
		},
		{
			title: '内核网口',
			dataIndex: 'osIfname',
			render: (v: string) => <span className="app-ui-mono">{v}</span>,
		},
		{
			title: 'MAC',
			dataIndex: 'mac',
			render: (v: string) => <span className="app-ui-mono">{v}</span>,
		},
		{
			title: '驱动',
			dataIndex: 'driver',
			render: (drv: string) => (
				<Tag color={drv.toLowerCase() === 'vfio-pci' ? 'blue' : 'default'}>{drv}</Tag>
			),
		},
		{
			title: '当前归属',
			key: 'poolState',
			render: (_, row) => {
				if (row.currentlyAttached) return <Tag color="success">在业务池</Tag>;
				if (row.currentlyVfio) return <Tag color="warning">vfio 残留（未入池）</Tag>;
				return <Tag>OS 未接管</Tag>;
			},
		},
	];

	if (loading) {
		return (
			<PageStack>
				<PageHeader
					title="业务网卡管理"
					description="统一管理交由 VPP/vBras 数据面池接管的物理业务网卡（不区分 WAN/LAN，不限数量）。"
				/>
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
				<PageHeader
					title="业务网卡管理"
					description="统一管理交由 VPP/vBras 数据面池接管的物理业务网卡（不区分 WAN/LAN，不限数量）。"
				/>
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

	const isSeparatedMgmt = Boolean(mgmtPci && controlPlanePci && controlPlanePci !== mgmtPci);
	const inUseOccupations = (preview?.occupations ?? []).filter((o) => o.in_use);
	const canSubmitPreview = Boolean(preview && (!preview.has_in_use_removals || forceConfirm));

	return (
		<>
			<PageStack>
				<PageHeader
					title="业务网卡管理"
					description="勾选需要交由 VPP 数据面池接管的非管理物理网卡；未勾选或移出池的口将统一退回 OS 内核，保持 1:1 强一致。业务 IP 与角色归属请在「设置网口IP」或上层控制器配置。"
				/>

				<ContentBlock>
					<BlockHeader title="管理面网卡（OS 受保护，不可入池）" />
					<Card variant="padded">
						<Space direction="vertical" size={8} style={{ width: '100%' }}>
							{isSeparatedMgmt ? (
								<>
									<div>
										<Tag>PaaS 访问管理口</Tag>
										<Typography.Text style={{ color: '#389e0d' }}>{labelForPci(mgmtPci)}</Typography.Text>
									</div>
									<div>
										<Tag color="blue">控制器互通管理口</Tag>
										<Typography.Text style={{ color: '#389e0d' }}>{labelForPci(controlPlanePci)}</Typography.Text>
										{status.reported_management_ip ? (
											<Typography.Text type="secondary" style={{ marginLeft: 8 }}>
												（上报 IP：{status.reported_management_ip}）
											</Typography.Text>
										) : null}
									</div>
								</>
							) : mgmtPci ? (
								<div>
									<Tag>管理口</Tag>
									<Typography.Text style={{ color: '#389e0d' }}>{labelForPci(mgmtPci)}</Typography.Text>
									{status.reported_management_ip ? (
										<Typography.Text type="secondary" style={{ marginLeft: 8 }}>
											（上报 IP：{status.reported_management_ip}）
										</Typography.Text>
									) : null}
									{status.mgmt_pci_locked === false ? (
										<Typography.Text type="secondary" style={{ marginLeft: 8 }}>
											（会话预览识别，首次应用时锁定）
										</Typography.Text>
									) : null}
								</div>
							) : (
								<Typography.Text type="secondary">
									请使用设备管理地址打开本页，系统将自动识别并锁定管理口。
								</Typography.Text>
							)}
							{routeProtectedExtraPcis.length > 0 ? (
								<Typography.Text type="secondary">
									已配置 OS 管理口静态路由的网卡（
									{routeProtectedExtraPcis.map((p) => labelForPci(p)).join('、')}
									）已受保护不可入池；如需释放，请先到「端点配置及IBR注册」删除其静态路由。
								</Typography.Text>
							) : null}
						</Space>
					</Card>
				</ContentBlock>

				<ContentBlock>
					<BlockHeader
						title="VPP 业务网卡池"
						action={
							<Space wrap>
								<Button onClick={() => setSelectedPcis(candidateRows.map((r) => r.pci))} disabled={candidateRows.length === 0}>
									全选全部非管理业务口
								</Button>
								<Button onClick={() => setSelectedPcis([])} disabled={selectedPcis.length === 0}>
									清空选择
								</Button>
								<Button type="primary" loading={previewing} onClick={() => void openPreview()}>
									预览变更并应用
								</Button>
							</Space>
						}
					/>
					<Card variant="padded">
						<Space direction="vertical" size={12} style={{ width: '100%' }}>
							<Space wrap>
								<Tag color={currentAttachSet.size > 0 ? 'success' : 'default'}>
									当前在池 {currentAttachSet.size} 块
								</Tag>
								<Tag color="processing">目标选中 {selectedPcis.length} 块</Tag>
							</Space>

							{selectedPcis.length >= POOL_SOFT_WARN_THRESHOLD ? (
								<Alert
									type="info"
									showIcon
									message={`目标业务口数量达到 ${selectedPcis.length} 块（≥ ${POOL_SOFT_WARN_THRESHOLD} 块）`}
									description="不限制数量；应用前请核对宿主机 DPDK 大页内存与 VPP worker 核数是否充足。"
								/>
							) : null}

							{selectedPcis.length === 0 && candidateRows.length > 0 ? (
								<Alert
									type="warning"
									showIcon
									message="目标业务口池为空（数据面将无业务口）"
									description="提交后仅将非管理业务口退回 OS 内核并移除其接口段；不同于「恢复出厂设置」，会保留 registervr.conf 设备身份与管理面配置。"
								/>
							) : null}

							<Table<NicTableRow>
								rowKey="pci"
								size="small"
								pagination={false}
								dataSource={candidateRows}
								columns={columns}
								rowSelection={{
									selectedRowKeys: selectedPcis,
									onChange: (keys) => setSelectedPcis(keys.map(String)),
								}}
								locale={{ emptyText: '未发现可用的非管理物理业务网卡' }}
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
				title="业务网卡池变更预览"
				open={previewOpen}
				width={760}
				okText={preview?.requires_vbras_restart ? '确认应用并重启 VBRAS' : '确认应用'}
				cancelText="取消"
				okButtonProps={{
					loading: applying,
					danger: Boolean(preview?.requires_vbras_restart || preview?.has_in_use_removals),
					disabled: !canSubmitPreview,
				}}
				onCancel={() => {
					setPreviewOpen(false);
					setForceConfirm(false);
				}}
				onOk={async () => {
					if (!preview || !canSubmitPreview) return;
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
						if (!data?.ok) throw new Error(data?.error || '应用失败');
						setPreviewOpen(false);
						setForceConfirm(false);
						const failed = Array.isArray(data.rebind_failed) ? data.rebind_failed.filter(Boolean) : [];
						if (failed.length > 0) {
							message.warning(`业务网卡池已更新，但以下口退回 OS 未完全成功：${failed.join(', ')}`);
						} else {
							message.success(
								data.vbras_restarted
									? '业务网卡池已对齐（已重启 VBRAS 并通知刷新 VR3）。'
									: '业务网卡池已对齐（免重启热更新）。',
							);
						}
						await reload();
					} catch (e) {
						const err = e as { response?: { data?: { error?: string } }; message?: string };
						const msg = err?.response?.data?.error || err?.message || '应用失败';
						setError(msg);
						message.error(msg);
					} finally {
						setApplying(false);
					}
				}}
			>
				{preview ? (
					<Space direction="vertical" size={12} style={{ width: '100%' }}>
						<Typography.Paragraph type="secondary" style={{ margin: 0 }}>
							{preview.preview_note}
						</Typography.Paragraph>

						<Space wrap>
							<Tag color="green">新增入池：{preview.add_pcis.length}</Tag>
							<Tag>保留在池：{preview.keep_pcis.length}</Tag>
							<Tag color={preview.remove_pcis.length > 0 ? 'orange' : 'default'}>
								移出退回 OS：{preview.remove_pcis.length}
							</Tag>
							{preview.requires_vbras_restart ? (
								<Tag color="red">需要短中断重启 VBRAS</Tag>
							) : (
								<Tag color="success">免重启</Tag>
							)}
						</Space>

						{preview.warnings.map((w, idx) => (
							<Alert key={idx} type="warning" showIcon message={w} />
						))}

						{preview.has_in_use_removals ? (
							<Alert
								type="error"
								showIcon
								message="检测到待移除业务口存在活跃配置或控制器引用"
								description={
									<Space direction="vertical" size={8} style={{ width: '100%' }}>
										<ul style={{ margin: 0, paddingLeft: 18 }}>
											{inUseOccupations.map((occ) => (
												<li key={occ.pci}>
													<Typography.Text strong>
														{occ.ifname}（{occ.pci}）
													</Typography.Text>
													：{occ.reasons.join('；')}
													{occ.subinterfaces.length > 0
														? `（将连带清理子接口：${occ.subinterfaces.join(', ')}）`
														: ''}
													{occ.managed_by_controller ? ' —— 请同步在 SDNC 控制器侧解除角色/隧道绑定' : ''}
												</li>
											))}
										</ul>
										<Checkbox checked={forceConfirm} onChange={(e) => setForceConfirm(e.target.checked)}>
											<Typography.Text type="danger" strong>
												我已了解上述业务中断与账本漂移风险，确认强制清理这些接口（含子接口）配置并退回 OS
											</Typography.Text>
										</Checkbox>
									</Space>
								}
							/>
						) : null}

						<pre className="app-code-block app-code-block-inset app-code-block-tall">
							{preview.config_content || '(无变更)'}
						</pre>
						{error ? <Alert type="error" showIcon message={error} /> : null}
					</Space>
				) : null}
			</Modal>
		</>
	);
}
