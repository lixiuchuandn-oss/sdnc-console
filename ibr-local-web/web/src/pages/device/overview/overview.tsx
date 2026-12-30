import { CloudUploadOutlined, PlayCircleOutlined, ReloadOutlined, StopOutlined } from '@ant-design/icons';
import { Alert, App as AntApp, Button, Descriptions, Grid, Progress, Space, Spin, Tag, Typography, message } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../../api/client';
import { BlockHeader } from '../../../components/BlockHeader';
import { Card } from '../../../components/Card';
import { ContentBlock } from '../../../components/ContentBlock';
import { PageHeader } from '../../../components/PageHeader';
import { PageStack } from '../../../components/PageStack';
import { formatNicSnapshotLine } from '../config/nicRoleResolve';

type NetLink = {
	speed_mbps?: number | null;
	speed_grade?: string;
	duplex?: string;
	mtu?: number | null;
	carrier?: boolean | null;
	driver?: string;
};

type NetEntry = {
	role: 'mgmt' | 'control_plane' | 'dataplane';
	attached: boolean;
	source: 'os' | 'vpp';
	name: string;
	ip: string;
	gateway?: string | null;
	rate?: string;
	display?: string;
	link?: NetLink;
	identity_missing?: boolean;
	/** 与 nic_roles 快照一致 */
	pci?: string;
	os_ifname?: string | null;
};

type StatusResp = {
	vr_name?: string;
	vbras_running?: boolean;
	vbras_process?: { service?: string; active_state?: string; main_pid?: string; tasks?: string; memory?: string } | null;
	system_info?: { hostname: string; platform: string; arch: string; kernel: string; node: string };
	os_name?: string;
	stats?: { cpu: number; cpu_count?: number; mem: number; disk: number; uptime: string; load_1: number; load_5: number; load_15: number };
	net_overview?: { mgmt?: NetEntry; control_plane?: NetEntry | null; session_access?: NetEntry[]; dataplane?: NetEntry[] };
	net_init_ok?: boolean;
	mgmt_pci?: string | null;
	mgmt_pci_locked?: boolean;
	control_plane_pci?: string | null;
	protected_mgmt_pcis?: string[] | null;
	mgmt_separated?: boolean;
	reported_management_ip?: string | null;
	reported_management_ip_source?: string | null;
	os_nic_attach_pci?: string[] | null;
	nics_initialized?: boolean;
	nic_roles?: { roles?: Array<{ pci?: string; os?: { speed_grade?: string; speed_mbps?: number | null }; vbras?: { speed_grade?: string; speed_mbps?: number | null } }> } | null;
	version?: string;
	cli_ok?: boolean;
	cli_error?: string | null;
	/** 与请求一致的链路 ID（响应头 `x-request-id` 同步） */
	trace_id?: string;
	/** 部分子系统失败时列出代号，如 `vbras_cli`、`system_stats` */
	degraded?: string[];
	/** 接入地址的 HTTP 可达性（未配置为 null；pending 表示后台探测中） */
	service_reachability?: {
		pending?: boolean;
		sdnc_console?: boolean | null;
		sdnc_csmctl?: boolean | null;
		tower?: boolean | null;
		sdwan?: boolean | null;
		aisoc?: boolean | null;
		checked_at?: number;
	};
};

type AgentSummary = {
	registration_finish?: boolean;
	registration_status?: 'ONLINE' | 'OFFLINE' | string;
	download_files?: string[];
	netjson?: Record<string, unknown> | null;
};

function clampPercent(n: unknown) {
	const v = Number(n);
	if (!Number.isFinite(v)) return 0;
	return Math.max(0, Math.min(100, v));
}

function fmtMaybe(s: unknown) {
	const v = String(s ?? '').trim();
	return v ? v : '-';
}

function fmtTime(ts: number | null) {
	if (!ts) return '-';
	try {
		return new Date(ts).toLocaleString();
	} catch {
		return '-';
	}
}

/** 资源使用：统一纯色蓝 + 圆头 */
const CHART_COLOR = '#1677ff';
const CHART_TRAIL = '#e6f4ff';

function linkGradeTagColor(grade: string) {
	const g = (grade || '').trim();
	if (!g || g === 'unknown') return 'default';
	const n = parseFloat(g.replace(/[^\d.]+/g, ''));
	const isG = g.includes('G');
	if (isG && Number.isFinite(n) && n >= 10) return 'purple';
	if (isG) return 'blue';
	if (g.includes('M')) return 'cyan';
	return 'default';
}

function linkDriverOnly(link: NetLink | undefined): string {
	const d = link?.driver != null ? String(link.driver).trim() : '';
	return d;
}

export function HomePage() {
	const navigate = useNavigate();
	const screens = Grid.useBreakpoint();
	const desktop = Boolean(screens.md);
	const nicCols = screens.sm ? (desktop ? 3 : 2) : 1;
	const metricCols = desktop ? 4 : 2;

	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<StatusResp | null>(null);
	const [agentSummary, setAgentSummary] = useState<AgentSummary | null>(null);
	const [lastUpdated, setLastUpdated] = useState<number | null>(null);
	const [op, setOp] = useState<null | 'start' | 'stop' | 'restart'>(null);
	const [opError, setOpError] = useState<string | null>(null);
	const mountedRef = useRef(true);

	const refresh = useCallback(
		async (opts?: { silent?: boolean }) => {
			const silent = Boolean(opts?.silent);
			if (!silent) setLoading(true);
			else setRefreshing(true);
			setError(null);
			try {
				const [statusRes, agentRes] = await Promise.allSettled([
					api.get<StatusResp>('/status'),
					api.get<AgentSummary>('/forwarding/agent/status'),
				]);
				if (!mountedRef.current) return;
				if (statusRes.status === 'fulfilled') {
					setStatus(statusRes.value.data);
					setLastUpdated(Date.now());
				} else {
					setError(statusRes.reason instanceof Error ? statusRes.reason.message : '请求失败');
				}
				if (agentRes.status === 'fulfilled') setAgentSummary(agentRes.value.data);
			} catch (e) {
				if (!mountedRef.current) return;
				setError(e instanceof Error ? e.message : '请求失败');
			} finally {
				if (mountedRef.current) {
					if (!silent) setLoading(false);
					setRefreshing(false);
				}
			}
		},
		[],
	);

	const [reporting, setReporting] = useState(false);
	const [syncing, setSyncing] = useState(false);
	const { modal } = AntApp.useApp();
	const reportManagementIp = useCallback(async () => {
		setReporting(true);
		try {
			const { data } = await api.post<{ ok?: boolean; management_ip?: string; error?: string }>(
				'/sys/sdnc/report-management-ip',
				{},
			);
			if (!data?.ok) {
				message.error(data?.error || '上报失败');
				return;
			}
			message.success(`管理口地址已上报到 SDN Console：${data.management_ip ?? ''}`);
		} catch (e) {
			const err = e as { response?: { data?: { error?: string } }; message?: string };
			message.error(err?.response?.data?.error || err?.message || '上报失败');
		} finally {
			if (mountedRef.current) setReporting(false);
		}
	}, []);

	const csmctlReachable = status?.service_reachability?.sdnc_csmctl === true;
	const registrationOnline =
		agentSummary?.registration_status === 'ONLINE' || Boolean(agentSummary?.registration_finish);
	const nicsReady = Boolean(status?.nics_initialized);
	const canSyncControllerConfig = nicsReady && csmctlReachable && registrationOnline;

	const syncControllerConfig = useCallback(() => {
		if (!nicsReady) {
			message.warning('请先完成网卡初始化');
			return;
		}
		if (!csmctlReachable) {
			message.warning('本机与 SDN CSMCTL 不可达，无法同步');
			return;
		}
		if (!registrationOnline) {
			message.warning('设备未注册（非 ONLINE），无法同步');
			return;
		}
		modal.confirm({
			title: '从控制器同步配置？',
			content: '将清空本机校验和，由 download 在下一轮拉取并应用控制器当前业务配置，可能覆盖本机已改 CLI。',
			okText: '同步',
			cancelText: '取消',
			onOk: async () => {
				setSyncing(true);
				try {
					const { data } = await api.post<{ ok?: boolean; error?: string; message?: string }>(
						'/forwarding/agent/sync-controller-config',
						{},
					);
					if (!data?.ok) {
						message.error(data?.error || '同步失败');
						return;
					}
					message.success(data.message || '已请求从控制器同步配置，约 40 秒内由 download 拉取');
					await refresh({ silent: true });
				} catch (e) {
					const err = e as { response?: { data?: { error?: string } }; message?: string };
					message.error(err?.response?.data?.error || err?.message || '同步失败');
				} finally {
					if (mountedRef.current) setSyncing(false);
				}
			},
		});
	}, [csmctlReachable, modal, nicsReady, refresh, registrationOnline]);

	const refreshRef = useRef(refresh);
	refreshRef.current = refresh;
	useEffect(() => {
		refreshRef.current = refresh;
	}, [refresh]);

	const runOp = useCallback(
		async (kind: 'start' | 'stop' | 'restart') => {
			setOp(kind);
			setOpError(null);
			try {
				await api.post(`/${kind}`);
				await refresh({ silent: true });
			} catch (e) {
				setOpError(e instanceof Error ? e.message : '操作失败');
			} finally {
				setOp(null);
			}
		},
		[refresh],
	);

	useEffect(() => {
		mountedRef.current = true;
		refresh({ silent: false }).catch(() => {});
		const tick = () => {
			if (document.visibilityState !== 'visible') return;
			refreshRef.current({ silent: true }).catch(() => {});
		};
		const t = window.setInterval(tick, 5000);
		const onVis = () => {
			if (document.visibilityState === 'visible') refreshRef.current({ silent: true }).catch(() => {});
		};
		document.addEventListener('visibilitychange', onVis);
		return () => {
			mountedRef.current = false;
			window.clearInterval(t);
			document.removeEventListener('visibilitychange', onVis);
		};
	}, [refresh]);

	const stats = status?.stats;
	const cpu = clampPercent(stats?.cpu ?? 0);
	const mem = clampPercent(stats?.mem ?? 0);
	const disk = clampPercent(stats?.disk ?? 0);
	const running = Boolean(status?.vbras_running);

	const cpuCount = Math.max(1, Number(stats?.cpu_count ?? 1));
	const loadToPercent = (n: unknown) => {
		if (typeof n !== 'number' || !Number.isFinite(n)) return 0;
		return Math.max(0, Math.min(100, Math.round((n / cpuCount) * 1000) / 10));
	};
	const fmtLoad = (n: unknown) => {
		if (typeof n !== 'number' || !Number.isFinite(n)) return '-';
		return n.toFixed(2);
	};

	const gaugeSize = useMemo(() => (desktop ? 128 : 96), [desktop]);

	const MetricGauge = ({
		title,
		percent,
		format,
	}: {
		title: string;
		percent: number;
		format: () => string;
	}) => {
		return (
			<div className="app-dash-metric-item app-dash-gauge-item app-dash-chart">
				<Progress
					type="dashboard"
					percent={percent}
					size={gaugeSize}
					strokeColor={CHART_COLOR}
					strokeLinecap="round"
					trailColor={CHART_TRAIL}
					format={() => (
						<div className="app-dash-gauge-format">
							<div className="app-ui-muted">{title}</div>
							<div className="app-ui-strong app-ui-mono">{format()}</div>
						</div>
					)}
				/>
			</div>
		);
	};

	const mgmtNetItems = useMemo(() => {
		const ov = status?.net_overview ?? {};
		const hasSeparatedCp = Boolean(ov.control_plane?.pci && ov.control_plane.pci !== ov.mgmt?.pci);
		const items: Array<{ key: string; title: string; hint: string | null; v?: NetEntry }> = hasSeparatedCp
			? [
					{
						key: 'mgmt',
						title: 'PaaS 访问管理口',
						hint: ov.mgmt?.identity_missing ? null : '当前浏览器访问口 · 已受保护',
						v: ov.mgmt,
					},
					{
						key: 'control_plane',
						title: '控制器互通管理口',
						hint: `路由至控制器出口${status?.reported_management_ip ? ` · 上报 IP ${status.reported_management_ip}` : ''} · 已受保护`,
						v: ov.control_plane ?? undefined,
					},
				]
			: [
					{
						key: 'mgmt',
						title: '管理口',
						hint: null,
						v: ov.mgmt,
					},
				];
		const sessionAccess = Array.isArray(ov.session_access) ? ov.session_access : [];
		sessionAccess.forEach((entry, idx) => {
			items.push({
				key: entry.pci || `session-access-${idx}`,
				title: sessionAccess.length > 1 ? `PaaS 访问口 ${idx + 1}` : 'PaaS 访问口',
				hint: '当前浏览器访问口 · 已自动保护',
				v: entry,
			});
		});
		return items;
	}, [status?.net_overview, status?.reported_management_ip]);

	const dataplaneNetItems = useMemo(() => {
		const list = Array.isArray(status?.net_overview?.dataplane) ? status!.net_overview!.dataplane! : [];
		return list.map((v, idx) => ({
			key: v.pci || `${v.name}-${idx}`,
			title: `业务口 ${idx + 1}`,
			hint: null as string | null,
			v,
		}));
	}, [status?.net_overview?.dataplane]);

	const renderNicCard = (it: { key: string; title: string; hint: string | null; v?: NetEntry }) => {
		const v = it.v;
		const isVpp = v?.source === 'vpp';
		const ip = v?.ip || '-';
		const rate = v?.rate || '-';
		const name = v?.name || '-';
		const gw = v?.gateway || '';
		const link = v?.link;
		const gradeShow =
			(link?.speed_grade && link.speed_grade !== 'unknown' ? link.speed_grade : '') ||
			(rate && rate !== '-' ? rate : '') ||
			'unknown';
		const driverLine = linkDriverOnly(link);
		const snapText = formatNicSnapshotLine({
			pci: v?.pci,
			isVpp,
			roles: status?.nic_roles?.roles,
			link,
			rate,
		});
		return (
			<div key={it.key} className="app-dash-nic-item">
				<div className="app-dash-nic-head">
					<span className="app-ui-strong">{it.title}</span>
					<Space size={6} wrap>
						<Tag color={isVpp ? 'green' : 'default'} style={{ marginInlineEnd: 0 }}>
							{isVpp ? '业务转发' : '系统管理'}
						</Tag>
						<Tag color={linkGradeTagColor(gradeShow)} style={{ marginInlineEnd: 0 }}>
							{gradeShow === 'unknown' ? '未知' : gradeShow}
						</Tag>
					</Space>
				</div>
				<div className="app-dash-nic-row">
					<span className="app-ui-sm-strong app-ui-mono">{ip}</span>
					<span className="app-ui-sm app-ui-mono">
						{typeof link?.speed_mbps === 'number' && link.speed_mbps > 0
							? `${link.speed_mbps} Mb/s`
							: rate !== '-'
								? rate
								: ''}
					</span>
				</div>
				<div className="app-dash-nic-row">
					<span className="app-ui-sm app-ui-mono">{name}</span>
					{gw ? <span className="app-ui-sm app-ui-mono">GW {gw}</span> : <span />}
				</div>
				{snapText ? <p className="app-ui-sm app-ui-mono" style={{ margin: 0 }}>{snapText}</p> : null}
				{it.hint ? <p className="app-ui-sm app-ui-muted" style={{ margin: 0 }}>{it.hint}</p> : null}
				{driverLine ? <p className="app-ui-sm app-ui-mono" style={{ margin: 0 }}>{driverLine}</p> : null}
			</div>
		);
	};

	const nicRows = useMemo(() => {
		const cards: Array<
			| { kind: 'nic'; key: string; title: string; hint: string | null; v?: NetEntry }
			| { kind: 'empty'; key: string }
		> = [
			...mgmtNetItems.map((it) => ({ kind: 'nic' as const, ...it })),
			...dataplaneNetItems.map((it) => ({ kind: 'nic' as const, ...it })),
		];
		if (dataplaneNetItems.length === 0) {
			cards.push({ kind: 'empty', key: 'dataplane-empty' });
		}
		const chunkSize = Math.max(1, nicCols);
		const rows: Array<typeof cards> = [];
		for (let i = 0; i < cards.length; i += chunkSize) {
			rows.push(cards.slice(i, i + chunkSize));
		}
		return rows;
	}, [mgmtNetItems, dataplaneNetItems, nicCols]);

	const healthItems = useMemo(() => {
		const r = status?.service_reachability;
		const pending = Boolean(r?.pending);
		const sdnc = r?.sdnc_console ?? r?.tower ?? null;
		const csm = r?.sdnc_csmctl ?? r?.sdwan ?? null;
		const aisoc = r?.aisoc ?? null;
		const line = (v: boolean | null): { ok: boolean; neutral: boolean; value: string } => {
			if (pending) return { ok: false, neutral: true, value: '检测中…' };
			if (v === null) return { ok: false, neutral: true, value: '未配置' };
			return { ok: v, neutral: false, value: v ? '可达' : '不可达' };
		};
		const a = line(sdnc);
		const b = line(csm);
		const c = line(aisoc);
		const ibrKnown = agentSummary != null;
		const ibr = !ibrKnown
			? { ok: false, neutral: true, value: '检测中…' }
			: registrationOnline
				? { ok: true, neutral: false, value: 'ONLINE' }
				: { ok: false, neutral: false, value: 'OFFLINE' };
		return [
			{ key: 'sdnc', label: 'SDN Console', ...a },
			{ key: 'csm', label: 'SDN CSMCTL', ...b },
			{ key: 'ibr', label: 'IBR注册状态', ...ibr },
			{ key: 'aisoc', label: 'AI SOC', ...c },
		];
	}, [status?.service_reachability, agentSummary, registrationOnline]);

	return (
		<PageStack className="app-dashboard">
			<div className="app-dashboard-header">
				<PageHeader title="仪表板" description="查看设备运行状态、网卡与服务健康状况。" />
				<div className="app-dashboard-header-actions">
					<span className="app-ui-muted app-dashboard-updated">
						最后更新：{fmtTime(lastUpdated)}
						{refreshing ? '（更新中…）' : ''}
					</span>
					<Space wrap>
						<Button icon={<CloudUploadOutlined />} onClick={() => void reportManagementIp()} loading={reporting}>
							上报管理地址
						</Button>
						<Button
							onClick={() => void syncControllerConfig()}
							loading={syncing}
							disabled={!canSyncControllerConfig}
							title={
								canSyncControllerConfig
									? undefined
									: '需网卡已初始化、CSMCTL 可达，且 IBR注册状态为 ONLINE'
							}
						>
							从控制器同步配置
						</Button>
						<Button onClick={() => refresh({ silent: false })} loading={loading || refreshing}>
							刷新
						</Button>
					</Space>
				</div>
			</div>

			{error ? (
				<Alert
					type="error"
					showIcon
					message="状态获取失败"
					description={<Typography.Text type="danger">{error}</Typography.Text>}
					action={
						<Button size="small" onClick={() => refresh({ silent: false })}>
							重试
						</Button>
					}
					style={{ marginBottom: 16 }}
				/>
			) : null}

			{!error && status?.degraded && status.degraded.length > 0 ? (
				<Alert
					type="warning"
					showIcon
					message="部分状态来源不可用"
					description={
						<span>
							<Typography.Text type="secondary">子系统：{status.degraded.join('、')}</Typography.Text>
							{status.trace_id ? (
								<>
									<br />
									<Typography.Text type="secondary" copyable>
										trace_id：{status.trace_id}
									</Typography.Text>
								</>
							) : null}
						</span>
					}
					style={{ marginBottom: 0 }}
				/>
			) : null}

			{loading && !status ? (
				<ContentBlock>
					<Card variant="padded">
						<div style={{ display: 'flex', justifyContent: 'center', padding: '24px 0' }}>
							<Spin tip="加载中…" />
						</div>
					</Card>
				</ContentBlock>
			) : (
				<>
					<ContentBlock>
							<BlockHeader title="运行控制" />
							<Card variant="padded">
							<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 16, flexWrap: 'wrap' }}>
								<div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 260 }}>
									<div className={`app-dash-run-icon${running ? ' app-dash-run-icon--on' : ''}`}>
										{running ? <PlayCircleOutlined style={{ fontSize: 20 }} /> : <StopOutlined style={{ fontSize: 18 }} />}
									</div>
									<div style={{ minWidth: 0 }}>
										<div className={`app-ui-strong${running ? ' app-dash-run-title--on' : ' app-dash-run-title--off'}`}>
											{running ? '运行中' : '未运行'}
										</div>
										<div className="app-ui-muted" style={{ marginTop: 4 }}>
											运行时长 <span className="app-ui-strong app-ui-mono">{fmtMaybe(stats?.uptime)}</span>
										</div>
									</div>
								</div>

								<div style={{ display: 'flex', gap: 8 }}>
									<Button
										type="primary"
										icon={<PlayCircleOutlined />}
										loading={op === 'start'}
										disabled={running || op !== null}
										onClick={() => runOp('start')}
									>
										启动
									</Button>
									<Button
										icon={<ReloadOutlined />}
										loading={op === 'restart'}
										disabled={op !== null}
										onClick={() => runOp('restart')}
									>
										重启
									</Button>
									<Button
										danger
										icon={<StopOutlined />}
										loading={op === 'stop'}
										disabled={!running || op !== null}
										onClick={() => runOp('stop')}
									>
										停止
									</Button>
								</div>
							</div>

							<div className="app-dash-divider" />

							<div style={{ display: 'grid', gap: 8 }}>
								{healthItems.map((it) => (
									<div key={it.key} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
										<div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
											<div
												className={`app-dash-health-dot${
													it.neutral ? ' app-dash-health-dot--neutral' : it.ok ? ' app-dash-health-dot--ok' : ' app-dash-health-dot--warn'
												}`}
											/>
											<span className="app-ui-muted">{it.label}</span>
										</div>
										<span className="app-ui-muted app-ui-mono">{it.value}</span>
									</div>
								))}
							</div>

							{opError ? (
								<Typography.Paragraph type="danger" style={{ marginTop: 12, marginBottom: 0, whiteSpace: 'pre-wrap' }}>
									{opError}
								</Typography.Paragraph>
							) : null}

							{status?.cli_ok || !status?.cli_error ? null : (
								<Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0, whiteSpace: 'pre-wrap' }}>
									{status.cli_error}
								</Typography.Paragraph>
							)}
							</Card>
						</ContentBlock>

						<ContentBlock>
							<BlockHeader title="网卡监控" />
							<Card
								variant="padded"
								footer={
									<div className="app-dash-init-status">
										<div>
											<span className="app-ui-muted">初始化状态</span>
										</div>
										<div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
											{status?.reported_management_ip ? (
												<span className="app-ui-muted app-ui-mono">
													上报管理 IP：{status.reported_management_ip}
													{status.reported_management_ip_source === 'override' ? '（配置覆盖）' : ''}
												</span>
											) : null}
											<Tag color={status?.nics_initialized ? 'green' : 'orange'} style={{ marginInlineEnd: 0 }}>
												{status?.nics_initialized ? '已完成' : '未完成'}
											</Tag>
											<Tag color={status?.net_init_ok ? 'green' : 'default'} style={{ marginInlineEnd: 0 }}>
												{status?.net_init_ok ? '接管正常' : '接管未就绪'}
											</Tag>
										</div>
									</div>
								}
							>
							<div>
								{nicRows.map((row, rowIdx) => (
									<div
										key={`nic-row-${rowIdx}`}
										className="app-dash-nic-grid"
										style={{
											gridTemplateColumns: `repeat(${nicCols}, minmax(0, 1fr))`,
											...(rowIdx > 0
												? {
														borderTop: '1px solid var(--app-border)',
														marginTop: 12,
														paddingTop: 12,
													}
												: {}),
										}}
									>
										{row.map((item) =>
											item.kind === 'nic' ? (
												renderNicCard(item)
											) : (
												<div key={item.key} className="app-dash-nic-item">
													<div className="app-dash-nic-head">
														<span className="app-ui-strong">业务网卡</span>
														<Tag style={{ marginInlineEnd: 0 }}>未接管</Tag>
													</div>
													<span className="app-ui-muted">暂未接管业务网卡</span>
													<Button
														type="link"
														size="small"
														style={{ padding: 0, width: 'fit-content' }}
														onClick={() => navigate('/device/nics')}
													>
														前往业务网卡
													</Button>
												</div>
											),
										)}
									</div>
								))}
							</div>
							</Card>
						</ContentBlock>

						<ContentBlock>
							<BlockHeader title="系统信息" />
							<Card variant="padded">
							<Descriptions size="small" column={desktop ? 4 : 2}>
								<Descriptions.Item label="操作系统">{fmtMaybe(status?.os_name)}</Descriptions.Item>
								<Descriptions.Item label="Kernel">{fmtMaybe(status?.system_info?.kernel)}</Descriptions.Item>
								<Descriptions.Item label="Node">{fmtMaybe(status?.system_info?.node)}</Descriptions.Item>
								<Descriptions.Item label="平台">
									{status?.system_info ? `${status.system_info.platform} / ${status.system_info.arch}` : '-'}
								</Descriptions.Item>
							</Descriptions>
							</Card>
						</ContentBlock>

					<ContentBlock>
						<BlockHeader title="资源使用" />
							<Card variant="padded">
							<div
								className="app-dash-metric-grid"
								style={{ gridTemplateColumns: `repeat(${metricCols}, minmax(0, 1fr))` }}
							>
								<MetricGauge title="CPU" percent={cpu} format={() => `${cpu}%`} />
								<MetricGauge title="内存" percent={mem} format={() => `${mem}%`} />
								<MetricGauge title="磁盘" percent={disk} format={() => `${disk}%`} />
								<div className="app-dash-metric-item app-dash-load-item">
									<div className="app-dash-load-block">
										<div className="app-ui-muted">Load Average</div>
										<div className="app-dash-load-list">
											{(
												[
													['1m', stats?.load_1],
													['5m', stats?.load_5],
													['15m', stats?.load_15],
												] as const
											).map(([label, raw]) => (
												<div key={label} className="app-dash-load-row">
													<div className="app-dash-load-row-head">
														<span className="app-ui-muted">{label}</span>
														<span className="app-ui-strong app-ui-mono">{fmtLoad(raw)}</span>
													</div>
													<Progress
														percent={loadToPercent(raw)}
														showInfo={false}
														strokeColor={CHART_COLOR}
														strokeLinecap="round"
														trailColor={CHART_TRAIL}
														size="small"
													/>
												</div>
											))}
										</div>
									</div>
								</div>
							</div>
							</Card>
						</ContentBlock>

						<ContentBlock>
							<BlockHeader title="VBRAS 进程" />
							<Card variant="padded">
							{status?.vbras_process ? (
								<Descriptions size="small" column={1}>
									<Descriptions.Item label="Service">{fmtMaybe(status.vbras_process.service)}</Descriptions.Item>
									<Descriptions.Item label="Active">{fmtMaybe(status.vbras_process.active_state)}</Descriptions.Item>
									<Descriptions.Item label="PID">{fmtMaybe(status.vbras_process.main_pid)}</Descriptions.Item>
									<Descriptions.Item label="Tasks">{fmtMaybe(status.vbras_process.tasks)}</Descriptions.Item>
									<Descriptions.Item label="Memory">{fmtMaybe(status.vbras_process.memory)}</Descriptions.Item>
								</Descriptions>
							) : (
								<span className="app-ui-muted">暂无进程信息</span>
							)}
							</Card>
						</ContentBlock>

						<ContentBlock>
							<BlockHeader title="Agent / 云下发" />
							<Card variant="padded">
							<Descriptions size="small" column={1}>
								<Descriptions.Item label="IBR注册状态">
									{agentSummary?.registration_status === 'ONLINE' || agentSummary?.registration_finish ? (
										<Tag color="green">ONLINE</Tag>
									) : (
										<Tag>OFFLINE</Tag>
									)}
								</Descriptions.Item>
								<Descriptions.Item label="Download 包">
									{(agentSummary?.download_files?.length ?? 0) > 0
										? `${agentSummary!.download_files!.length} 个`
										: '无'}
								</Descriptions.Item>
								<Descriptions.Item label="NetJSON 模块">
									{(() => {
										const keys =
											agentSummary?.netjson && typeof agentSummary.netjson === 'object'
												? Object.keys(agentSummary.netjson)
												: (agentSummary as { netjson_keys?: string[] } | null)?.netjson_keys;
										return keys?.length ? keys.join(', ') : '—';
									})()}
								</Descriptions.Item>
							</Descriptions>
							<Button type="link" size="small" style={{ padding: 0, marginTop: 8 }} onClick={() => navigate('/ops/agent')}>
								查看详情
							</Button>
							</Card>
						</ContentBlock>
				</>
			)}
		</PageStack>
	);
}
