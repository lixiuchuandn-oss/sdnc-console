import { DeleteOutlined, EditOutlined, PlusOutlined, SyncOutlined } from '@ant-design/icons';
import {
	Alert,
	App as AntApp,
	Button,
	Form,
	Input,
	Modal,
	Select,
	Space,
	Spin,
	Switch,
	Tag,
	Tooltip,
	Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../../api/client';
import type { ApiError } from '../../../api/apiError';
import { BlockHeader } from '../../../components/BlockHeader';
import { Card } from '../../../components/Card';
import { ContentBlock } from '../../../components/ContentBlock';
import { DataTable } from '../../../components/DataTable';
import { StatusDot } from '../../../components/StatusDot';

export type ManagedMgmtRouteView = {
	id: string;
	family: 'ipv4';
	dst: string;
	gateway: string;
	dev: string;
	pci: string;
	mac: string;
	metric: number | null;
	onlink: boolean;
	comment: string;
	created_at: string;
	updated_at: string;
	in_kernel: boolean;
	status: 'active' | 'missing' | 'iface_down' | 'error';
	status_detail?: string;
	matches_control_plane?: boolean;
};

type WhitelistOsIface = {
	name: string;
	ipv4s: string[];
	operstate: string;
	pci: string;
	mac: string;
	role_tags: Array<'access' | 'control_plane' | 'route_bound'>;
};

type SystemOsRouteView = {
	dst: string;
	gateway: string;
	dev: string;
	proto: string;
	scope: string;
	metric: number | null;
	src: string;
	onlink: boolean;
	linkdown: boolean;
	raw: string;
};

type ControllerRouteMode = 'direct' | 'default' | 'static' | 'other' | 'none' | 'unconfigured';

type ControlPlaneRouteSummary = {
	sdnc_target: string | null;
	sdnc_resolved_ip: string | null;
	sdnc_dev: string | null;
	sdnc_src: string;
	sdnc_ok: boolean;
	sdnc_route_mode?: ControllerRouteMode;
	sdnc_reachable?: boolean | null;
	csmctl_target: string | null;
	csmctl_resolved_ip: string | null;
	csmctl_dev: string | null;
	csmctl_src: string;
	csmctl_ok: boolean;
	csmctl_route_mode?: ControllerRouteMode;
	csmctl_reachable?: boolean | null;
};

type OverviewResp = {
	ok: boolean;
	config_path: string;
	routes: ManagedMgmtRouteView[];
	os_interfaces: WhitelistOsIface[];
	system_routes: SystemOsRouteView[];
	control_plane: ControlPlaneRouteSummary;
	warnings?: string[];
};

type RouteFormValues = {
	dst?: string;
	gateway?: string;
	dev?: string;
	comment?: string;
};

const ROLE_TAG_LABEL: Record<WhitelistOsIface['role_tags'][number], { text: string; color?: string }> = {
	access: { text: '访问口' },
	control_plane: { text: '控制器出口', color: 'blue' },
	route_bound: { text: '已绑路由', color: 'cyan' },
};

function isIfaceDownClient(operstate: string): boolean {
	const s = operstate.trim().toLowerCase();
	return s === 'down' || s === 'lowerlayerdown' || s === 'notpresent' || s === 'dormant';
}

function ipv4ToUint32Client(ip: string): number | null {
	const parts = ip.trim().split('.');
	if (parts.length !== 4) return null;
	let out = 0;
	for (const p of parts) {
		if (!/^\d{1,3}$/.test(p) || (p.length > 1 && p.startsWith('0'))) return null;
		const n = Number(p);
		if (!Number.isInteger(n) || n < 0 || n > 255) return null;
		out = ((out << 8) | n) >>> 0;
	}
	return out;
}

function uint32ToIpv4Client(n: number): string {
	const u = n >>> 0;
	return `${(u >>> 24) & 255}.${(u >>> 16) & 255}.${(u >>> 8) & 255}.${u & 255}`;
}

function inspectIpv4CidrClient(raw: string): { valid: boolean; error?: string; suggested?: string } {
	const t = raw.trim();
	if (!t) return { valid: false, error: '请输入目的网段 (CIDR)' };
	const slash = t.indexOf('/');
	if (slash <= 0 || slash !== t.lastIndexOf('/')) {
		return { valid: false, error: '请使用 CIDR 格式，例如 10.202.8.0/25' };
	}
	const ipInt = ipv4ToUint32Client(t.slice(0, slash));
	const pfxRaw = t.slice(slash + 1);
	if (ipInt === null || !/^\d{1,2}$/.test(pfxRaw)) {
		return { valid: false, error: 'IPv4 地址或掩码格式无效' };
	}
	const prefix = Number(pfxRaw);
	if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
		return { valid: false, error: '掩码位数须在 1 ~ 32 之间' };
	}
	if (prefix === 0) {
		return { valid: false, error: '禁止下发或覆盖默认路由（0.0.0.0/0）' };
	}
	const mask = (0xffffffff << (32 - prefix)) >>> 0;
	const netInt = (ipInt & mask) >>> 0;
	if (ipInt !== netInt) {
		const suggested = `${uint32ToIpv4Client(netInt)}/${prefix}`;
		return { valid: false, error: `不能包含主机位，请使用网络号 ${suggested}`, suggested };
	}
	return { valid: true };
}

function isGatewayInAnySubnetClient(gwRaw: string, cidrs: string[]): boolean {
	const gwInt = ipv4ToUint32Client(gwRaw);
	if (gwInt === null || cidrs.length === 0) return false;
	for (const c of cidrs) {
		const slash = c.indexOf('/');
		if (slash <= 0) continue;
		const ipInt = ipv4ToUint32Client(c.slice(0, slash));
		const pfx = Number(c.slice(slash + 1));
		if (ipInt === null || !Number.isInteger(pfx) || pfx < 0 || pfx > 32) continue;
		const mask = pfx === 0 ? 0 : ((0xffffffff << (32 - pfx)) >>> 0);
		if (((gwInt & mask) >>> 0) === ((ipInt & mask) >>> 0)) return true;
	}
	return false;
}

function extractApiError(e: unknown): { message: string; suggestedCidr?: string } {
	if (e && typeof e === 'object') {
		const apiErr = e as ApiError & { response?: { data?: { error?: string; suggested_cidr?: string } } };
		const fromInterceptor = typeof apiErr.suggestedCidr === 'string' ? apiErr.suggestedCidr.trim() : '';
		if (apiErr.response?.data?.error) {
			return {
				message: apiErr.response.data.error,
				suggestedCidr: apiErr.response.data.suggested_cidr || fromInterceptor || undefined,
			};
		}
		if (e instanceof Error) {
			return {
				message: e.message,
				...(fromInterceptor ? { suggestedCidr: fromInterceptor } : {}),
			};
		}
	}
	return { message: e instanceof Error ? e.message : '操作失败' };
}

export function MgmtRoutesCard(props: { refreshTrigger?: number; onRoutesChanged?: () => void }) {
	const { message } = AntApp.useApp();
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [overview, setOverview] = useState<OverviewResp | null>(null);
	const [showSystemRoutes, setShowSystemRoutes] = useState(false);
	const [reconciling, setReconciling] = useState(false);

	const [modalOpen, setModalOpen] = useState(false);
	const [editingRoute, setEditingRoute] = useState<ManagedMgmtRouteView | null>(null);
	const [saving, setSaving] = useState(false);
	const [submitError, setSubmitError] = useState<string | null>(null);
	const [suggestedCidr, setSuggestedCidr] = useState<string | null>(null);

	const [form] = Form.useForm<RouteFormValues>();
	const watchedDst = String(Form.useWatch('dst', form) ?? '');
	const watchedGateway = String(Form.useWatch('gateway', form) ?? '');
	const watchedDev = String(Form.useWatch('dev', form) ?? '');

	const loadOverview = useCallback(async () => {
		setLoading(true);
		setLoadError(null);
		try {
			const { data } = await api.get<OverviewResp>('/sys/mgmt-routes');
			setOverview(data);
		} catch (e) {
			setLoadError(extractApiError(e).message);
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadOverview();
	}, [loadOverview, props.refreshTrigger]);

	const osInterfaces = useMemo(() => overview?.os_interfaces ?? [], [overview?.os_interfaces]);
	const managedRoutes = useMemo(() => overview?.routes ?? [], [overview?.routes]);
	const systemRoutes = useMemo(() => overview?.system_routes ?? [], [overview?.system_routes]);
	const cp = overview?.control_plane;

	const hasMissingRoute = useMemo(() => managedRoutes.some((r) => r.status === 'missing'), [managedRoutes]);

	const dstCheck = useMemo(() => {
		if (!watchedDst.trim()) return null;
		return inspectIpv4CidrClient(watchedDst);
	}, [watchedDst]);

	const selectedIface = useMemo(
		() => osInterfaces.find((x) => x.name === watchedDev) ?? null,
		[osInterfaces, watchedDev],
	);

	const showNonDirectGwHint = useMemo(() => {
		const gwInt = ipv4ToUint32Client(watchedGateway);
		if (gwInt === null || !selectedIface || selectedIface.ipv4s.length === 0) return false;
		return !isGatewayInAnySubnetClient(watchedGateway, selectedIface.ipv4s);
	}, [watchedGateway, selectedIface]);

	/** 合并同机部署的 SDNC / CSMCTL 诊断态：默认只展示一条「控制器」结论，仅在地址或出口分离时补充显示第二条。 */
	const controllerDiagItems = useMemo(() => {
		if (!cp || (!cp.sdnc_target && !cp.csmctl_target)) return [];
		const primary = cp.sdnc_target
			? {
					label: '控制器',
					ip: cp.sdnc_resolved_ip || cp.sdnc_target,
					ok: cp.sdnc_ok,
					dev: cp.sdnc_dev,
					src: cp.sdnc_src,
					mode: cp.sdnc_route_mode ?? (cp.sdnc_ok ? 'other' : 'none'),
					reachable: cp.sdnc_reachable ?? null,
				}
			: {
					label: '控制器',
					ip: cp.csmctl_resolved_ip || cp.csmctl_target || '',
					ok: cp.csmctl_ok,
					dev: cp.csmctl_dev,
					src: cp.csmctl_src,
					mode: cp.csmctl_route_mode ?? (cp.csmctl_ok ? 'other' : 'none'),
					reachable: cp.csmctl_reachable ?? null,
				};
		const items = [primary];
		if (
			cp.sdnc_target &&
			cp.csmctl_target &&
			(cp.csmctl_resolved_ip !== cp.sdnc_resolved_ip || cp.csmctl_ok !== cp.sdnc_ok || cp.csmctl_dev !== cp.sdnc_dev)
		) {
			items.push({
				label: 'CSMCTL',
				ip: cp.csmctl_resolved_ip || cp.csmctl_target,
				ok: cp.csmctl_ok,
				dev: cp.csmctl_dev,
				src: cp.csmctl_src,
				mode: cp.csmctl_route_mode ?? (cp.csmctl_ok ? 'other' : 'none'),
				reachable: cp.csmctl_reachable ?? null,
			});
		}
		return items;
	}, [cp]);

	const controlPlaneHint = useMemo(() => {
		if (controllerDiagItems.length === 0) return null;
		return controllerDiagItems
			.map((it) => (it.ok && it.dev ? `${it.ip}（当前经 ${it.dev}）` : `${it.ip}（当前不可达）`))
			.join('；');
	}, [controllerDiagItems]);

	const openCreateModal = () => {
		setEditingRoute(null);
		setSubmitError(null);
		setSuggestedCidr(null);
		const defaultDev =
			osInterfaces.find((x) => x.role_tags.includes('control_plane'))?.name ??
			(osInterfaces.length === 1 ? osInterfaces[0]?.name : undefined) ??
			osInterfaces[0]?.name;
		form.resetFields();
		form.setFieldsValue({
			dev: defaultDev,
		});
		setModalOpen(true);
	};

	const openEditModal = (row: ManagedMgmtRouteView) => {
		setEditingRoute(row);
		setSubmitError(null);
		setSuggestedCidr(null);
		form.setFieldsValue({
			dst: row.dst,
			gateway: row.gateway,
			dev: row.dev,
			comment: row.comment || undefined,
		});
		setModalOpen(true);
	};

	const handleSubmit = async () => {
		try {
			const values = await form.validateFields();
			setSaving(true);
			setSubmitError(null);
			setSuggestedCidr(null);
			const payload = {
				dst: String(values.dst ?? '').trim(),
				gateway: String(values.gateway ?? '').trim(),
				dev: String(values.dev ?? '').trim(),
				comment: String(values.comment ?? '').trim(),
				...(editingRoute?.metric != null ? { metric: editingRoute.metric } : {}),
			};
			let warnings: string[] = [];
			if (editingRoute) {
				const { data } = await api.put<{ ok: boolean; warnings?: string[] }>(
					`/sys/mgmt-routes/${encodeURIComponent(editingRoute.id)}`,
					payload,
				);
				warnings = data?.warnings ?? [];
				message.success('已更新并生效');
			} else {
				const { data } = await api.post<{ ok: boolean; adopted?: boolean; warnings?: string[] }>(
					'/sys/mgmt-routes',
					payload,
				);
				warnings = data?.warnings ?? [];
				message.success(data?.adopted ? '已接管现有静态路由并保存' : '已保存并生效');
			}
			if (warnings.length > 0) {
				message.warning(warnings[0]);
			}
			setModalOpen(false);
			await loadOverview();
			props.onRoutesChanged?.();
		} catch (e) {
			if (e && typeof e === 'object' && 'errorFields' in (e as object)) return;
			const parsed = extractApiError(e);
			setSubmitError(parsed.message);
			if (parsed.suggestedCidr) setSuggestedCidr(parsed.suggestedCidr);
		} finally {
			setSaving(false);
		}
	};

	const handleDelete = (row: ManagedMgmtRouteView) => {
		Modal.confirm({
			title: '确认删除管理口静态路由？',
			content: (
				<div>
					<Typography.Paragraph style={{ marginBottom: row.matches_control_plane ? 8 : 0 }}>
						将从操作系统内核及持久化配置中移除：
						<Typography.Text code>{`${row.dst} via ${row.gateway} dev ${row.dev}`}</Typography.Text>
					</Typography.Paragraph>
					{row.matches_control_plane ? (
						<Alert
							type="warning"
							showIcon
							message="当前去往 SDN 控制器命中该网段"
							description="删除后本机可能无法连接控制器或导致巡检失败，请确认后继续。"
						/>
					) : null}
				</div>
			),
			okText: '确认删除',
			okType: 'danger',
			cancelText: '取消',
			onOk: async () => {
				try {
					await api.delete(`/sys/mgmt-routes/${encodeURIComponent(row.id)}`);
					message.success('已删除');
					await loadOverview();
					props.onRoutesChanged?.();
				} catch (e) {
					message.error(extractApiError(e).message);
				}
			},
		});
	};

	const handleReconcile = async () => {
		setReconciling(true);
		try {
			const { data } = await api.post<{
				ok: boolean;
				applied?: number;
				failed?: number;
				skipped_not_ready?: number;
			}>('/sys/mgmt-routes/reconcile', {});
			message.success(
				`对账完成：补回 ${data?.applied ?? 0} 条${
					(data?.failed ?? 0) > 0 || (data?.skipped_not_ready ?? 0) > 0
						? `，未就绪/异常 ${(data?.failed ?? 0) + (data?.skipped_not_ready ?? 0)} 条`
						: ''
				}`,
			);
			await loadOverview();
			props.onRoutesChanged?.();
		} catch (e) {
			message.error(extractApiError(e).message);
		} finally {
			setReconciling(false);
		}
	};

	const managedColumns: ColumnsType<ManagedMgmtRouteView> = [
		{
			title: '目的网段',
			dataIndex: 'dst',
			width: 150,
			render: (dst: string, row) => (
				<Space size={6} wrap>
					<Typography.Text code style={{ whiteSpace: 'nowrap' }}>
						{dst}
					</Typography.Text>
					{row.matches_control_plane ? <Tag color="blue">控制器</Tag> : null}
				</Space>
			),
		},
		{
			title: '下一跳网关',
			dataIndex: 'gateway',
			width: 132,
			render: (gw: string) => (
				<Typography.Text code style={{ whiteSpace: 'nowrap' }}>
					{gw}
				</Typography.Text>
			),
		},
		{
			title: '出接口',
			dataIndex: 'dev',
			width: 164,
			render: (dev: string) => {
				const info = osInterfaces.find((x) => x.name === dev);
				if (!info) {
					return (
						<Space size={6}>
							<Typography.Text type="danger">{dev}</Typography.Text>
							<Tag color="error">非 OS 口</Tag>
						</Space>
					);
				}
				return (
					<Space size={6} wrap>
						<Typography.Text>{dev}</Typography.Text>
						{info.role_tags
							.filter((t) => t !== 'route_bound')
							.map((t) => (
								<Tag key={t} color={ROLE_TAG_LABEL[t].color}>
									{ROLE_TAG_LABEL[t].text}
								</Tag>
							))}
					</Space>
				);
			},
		},
		{
			title: '状态',
			dataIndex: 'status',
			width: 102,
			onCell: () => ({ style: { whiteSpace: 'nowrap' } }),
			render: (st: ManagedMgmtRouteView['status'], row) => {
				const label =
					st === 'active'
						? '已生效'
						: st === 'missing'
							? '未生效'
							: st === 'iface_down'
								? '接口离线'
								: '异常';
				const dot = <StatusDot active={st === 'active'} label={label} />;
				return row.status_detail ? <Tooltip title={row.status_detail}>{dot}</Tooltip> : dot;
			},
		},
		{
			title: '备注',
			dataIndex: 'comment',
			ellipsis: true,
			render: (c: string) => c || <Typography.Text type="secondary">-</Typography.Text>,
		},
		{
			title: '操作',
			key: 'actions',
			width: 152,
			align: 'right',
			onHeaderCell: () => ({ style: { whiteSpace: 'nowrap' } }),
			onCell: () => ({ style: { whiteSpace: 'nowrap' } }),
			render: (_, row) => (
				<Space size={2} wrap={false}>
					<Button
						type="link"
						size="small"
						style={{ paddingInline: 4 }}
						icon={<EditOutlined />}
						onClick={() => openEditModal(row)}
					>
						编辑
					</Button>
					<Button
						type="link"
						size="small"
						style={{ paddingInline: 4 }}
						danger
						icon={<DeleteOutlined />}
						onClick={() => handleDelete(row)}
					>
						删除
					</Button>
				</Space>
			),
		},
	];

	const systemColumns: ColumnsType<SystemOsRouteView> = [
		{
			title: '目的网段',
			dataIndex: 'dst',
			width: 170,
			render: (dst: string) => <Typography.Text code>{dst}</Typography.Text>,
		},
		{
			title: '下一跳 / 源地址',
			key: 'hop',
			width: 170,
			render: (_, row) =>
				row.gateway ? (
					<Typography.Text code>{row.gateway}</Typography.Text>
				) : (
					<Typography.Text type="secondary">直连{row.src ? ` (${row.src})` : ''}</Typography.Text>
				),
		},
		{
			title: '出接口',
			dataIndex: 'dev',
			width: 110,
		},
		{
			title: '来源',
			key: 'origin',
			render: (_, row) => (
				<Space size={4} wrap>
					<Tag>{row.proto ? `proto ${row.proto}` : '系统'}</Tag>
					<Tag>只读</Tag>
				</Space>
			),
		},
	];

	const renderControllerDiagTag = (
		it: {
			label: string;
			ip: string;
			ok: boolean;
			dev: string | null;
			src: string;
			mode: ControllerRouteMode;
			reachable: boolean | null;
		},
		hasManagedRoutes: boolean,
	) => {
		if (!it.ok || it.mode === 'none') {
			return (
				<Tag key={it.label} color="warning">
					{hasManagedRoutes
						? `${it.label}未命中管理口路由（${it.ip}），请检查下方静态路由`
						: `当前跨网段未命中${it.label}（${it.ip}）路由，请点击「新增」配置`}
				</Tag>
			);
		}
		if (it.reachable === false) {
			const modeText = it.mode === 'direct' ? '直连' : it.mode === 'default' ? '默认路由' : '当前路由';
			return (
				<Tag key={it.label} color="warning">
					{`当前经 ${it.dev}（${modeText}）无法连上${it.label}（${it.ip}），跨网段场景请点击「新增」指定管理口`}
				</Tag>
			);
		}
		if (!hasManagedRoutes) {
			if (it.mode === 'direct') {
				return (
					<Tag key={it.label} color="green">
						{`当前与${it.label}（${it.ip}）同网段直连（${it.dev}${it.src ? ` · ${it.src}` : ''}），无需配置静态路由`}
					</Tag>
				);
			}
			if (it.mode === 'default') {
				return (
					<Tag key={it.label} color="green">
						{`当前经默认路由可达${it.label}（${it.ip} · ${it.dev}${it.src ? ` · ${it.src}` : ''}），无需配置静态路由`}
					</Tag>
				);
			}
			return (
				<Tag key={it.label} color="green">
					{`当前经系统路由可达${it.label}（${it.ip} · ${it.dev}${it.src ? ` · ${it.src}` : ''}），无需额外配置`}
				</Tag>
			);
		}
		return (
			<Tag key={it.label} color="green">
				{`${it.label}可达（${it.ip}）：经 ${it.dev}${it.src ? ` · 源 ${it.src}` : ''}`}
			</Tag>
		);
	};

	return (
		<>
			<ContentBlock>
				<BlockHeader
					title="管理口静态路由（可选）"
					action={
						<Space>
							{hasMissingRoute ? (
								<Button icon={<SyncOutlined />} loading={reconciling} onClick={() => void handleReconcile()}>
									重新应用
								</Button>
							) : null}
							<Button
								type="primary"
								icon={<PlusOutlined />}
								disabled={loading || osInterfaces.length === 0}
								onClick={openCreateModal}
							>
								新增
							</Button>
						</Space>
					}
				/>
				<Card variant="padded">
					<Spin spinning={loading}>
						<Typography.Paragraph type="secondary" style={{ marginTop: 0, marginBottom: 10 }}>
							适用场景：仅在管理口与 SDN 控制器跨网段不通时配置；同网段直连或默认路由可达可跳过（业务路由请至 SDN 控制器配置）。
						</Typography.Paragraph>

						{loadError ? (
							<Alert type="error" showIcon message={loadError} style={{ marginBottom: 12 }} />
						) : null}

						{controllerDiagItems.length > 0 ? (
							<Space size={8} wrap style={{ marginBottom: managedRoutes.length > 0 ? 12 : 4 }}>
								{controllerDiagItems.map((it) => renderControllerDiagTag(it, managedRoutes.length > 0))}
							</Space>
						) : managedRoutes.length === 0 ? (
							<Typography.Paragraph type="secondary" style={{ marginBottom: 4 }}>
								在「端点配置及IBR注册」保存接入地址后，此处将自动检测是否需要配置管理口静态路由。
							</Typography.Paragraph>
						) : null}

						{managedRoutes.length > 0 ? (
							<DataTable<ManagedMgmtRouteView>
								rowKey="id"
								columns={managedColumns}
								dataSource={managedRoutes}
								pageSize={10}
								showPagination={managedRoutes.length > 10}
							/>
						) : null}

						<div
							style={{
								marginTop: 12,
								paddingTop: 12,
								borderTop: '1px solid var(--app-border, #f0f0f0)',
							}}
						>
							<Space size={8} align="center">
								<Switch size="small" checked={showSystemRoutes} onChange={setShowSystemRoutes} />
								<Typography.Text type="secondary">
									查看系统当前路由（只读，共 {systemRoutes.length} 条）
								</Typography.Text>
							</Space>
							{showSystemRoutes ? (
								<div style={{ marginTop: 12 }}>
									<DataTable<SystemOsRouteView>
										rowKey={(r) => `${r.dst}-${r.gateway}-${r.dev}-${r.proto}-${r.metric ?? ''}`}
										columns={systemColumns}
										dataSource={systemRoutes}
										pageSize={8}
										showPagination={systemRoutes.length > 8}
										locale={{ emptyText: '当前 OS 管理口暂无其它系统路由' }}
									/>
								</div>
							) : null}
						</div>
					</Spin>
				</Card>
			</ContentBlock>

			<Modal
				title={editingRoute ? '编辑管理口静态路由' : '新增管理口静态路由'}
				open={modalOpen}
				onCancel={() => {
					if (!saving) setModalOpen(false);
				}}
				onOk={() => void handleSubmit()}
				confirmLoading={saving}
				okText="确定保存"
				cancelText="取消"
				destroyOnClose
			>
				<Form form={form} layout="vertical" style={{ marginTop: 12 }}>
					<Form.Item
						label="目的网段 (CIDR)"
						name="dst"
						rules={[
							{ required: true, whitespace: true, message: '请输入目的网段 (CIDR)' },
							{
								validator: async (_, v) => {
									const s = String(v ?? '').trim();
									if (!s) return;
									const res = inspectIpv4CidrClient(s);
									if (!res.valid) throw new Error(res.error || '格式无效');
								},
							},
						]}
						extra={
							<Space direction="vertical" size={4} style={{ width: '100%' }}>
								{dstCheck && !dstCheck.valid && dstCheck.suggested ? (
									<Space size={8}>
										<Typography.Text type="warning">建议规范网络号：{dstCheck.suggested}</Typography.Text>
										<Button
											type="link"
											size="small"
											style={{ padding: 0, height: 'auto' }}
											onClick={() => form.setFieldsValue({ dst: dstCheck.suggested })}
										>
											一键填入
										</Button>
									</Space>
								) : null}
								{!editingRoute && controlPlaneHint ? (
									<Typography.Text type="secondary">控制器地址：{controlPlaneHint}</Typography.Text>
								) : null}
							</Space>
						}
					>
						<Input placeholder="例如 10.202.8.0/25" disabled={saving} />
					</Form.Item>

					<Form.Item
						label="下一跳网关"
						name="gateway"
						rules={[
							{ required: true, whitespace: true, message: '请输入下一跳网关 IPv4' },
							{
								validator: async (_, v) => {
									const s = String(v ?? '').trim();
									if (!s) return;
									if (ipv4ToUint32Client(s) === null) throw new Error('请输入合法 IPv4 地址');
								},
							},
						]}
						extra={
							showNonDirectGwHint ? (
								<Typography.Text type="warning">
									提示：该网关不在所选网卡当前网段内，请确认链路可达
								</Typography.Text>
							) : null
						}
					>
						<Input placeholder="例如 10.205.16.1" disabled={saving} />
					</Form.Item>

					<Form.Item
						label="出接口（OS 管理口）"
						name="dev"
						rules={[{ required: true, message: '请选择 OS 管理口' }]}
					>
						<Select
							placeholder="选择留在操作系统内的管理口"
							disabled={saving}
							options={osInterfaces.map((iface) => {
								const addrText = iface.ipv4s.length > 0 ? iface.ipv4s.join(', ') : '无 IPv4';
								const downTag = isIfaceDownClient(iface.operstate) ? ' [离线]' : '';
								const tagText = iface.role_tags
									.filter((t) => t !== 'route_bound')
									.map((t) => `[${ROLE_TAG_LABEL[t].text}]`)
									.join(' ');
								return {
									value: iface.name,
									label: `${iface.name} · ${addrText}${downTag}${tagText ? ` ${tagText}` : ''}`,
								};
							})}
						/>
					</Form.Item>

					<Form.Item label="备注（可选）" name="comment">
						<Input maxLength={64} placeholder="例如 私有云对接能力池 SDNC 网段" disabled={saving} />
					</Form.Item>

					{submitError ? (
						<Alert
							type="error"
							showIcon
							message={submitError}
							action={
								suggestedCidr ? (
									<Button
										size="small"
										onClick={() => {
											form.setFieldsValue({ dst: suggestedCidr });
											setSuggestedCidr(null);
											setSubmitError(null);
										}}
									>
										改用 {suggestedCidr}
									</Button>
								) : undefined
							}
						/>
					) : null}
				</Form>
			</Modal>
		</>
	);
}
