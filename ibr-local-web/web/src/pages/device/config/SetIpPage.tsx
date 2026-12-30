import { LockOutlined, RightOutlined, UnlockOutlined } from '@ant-design/icons';
import { Alert, App as AntApp, Button, Input, List, Segmented, Space, Spin, Tag, Typography } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../../api/client';
import { BlockHeader } from '../../../components/BlockHeader';
import { Card } from '../../../components/Card';
import { ConfigFileDrawer } from '../../../components/ConfigFileDrawer';
import { ContentBlock } from '../../../components/ContentBlock';
import { PageHeader } from '../../../components/PageHeader';
import { PageStack } from '../../../components/PageStack';
import { useConfigFileEditor } from '../../../hooks/useConfigFileEditor';

const SET_IP_PAGE_DESC =
	'统一配置已接管业务口的 IPv4 / IPv6、静态或 DHCP 模式以及默认路由网关。检测到控制器下发配置（.bak）时默认锁屏只读。';

type InterfaceIpRow = {
	pci: string;
	ifname: string;
	mode: 'static' | 'dhcp';
	ipv4: string;
	ipv6: string;
	state: string;
	speed_grade: string;
	speed_mbps: number | null;
};

type InterfacesIpResp = {
	ok: boolean;
	nics_initialized: boolean;
	interfaces: InterfaceIpRow[];
	default_gateway: string;
	controller_managed_bak: boolean;
	controller_bak_files: string[];
	error?: string;
};

type DraftRow = {
	mode: 'static' | 'dhcp';
	ipv4: string;
	ipv6: string;
};

export function SetIpPage() {
	const navigate = useNavigate();
	const { message, modal } = AntApp.useApp();
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [resp, setResp] = useState<InterfacesIpResp | null>(null);
	const [draftByPci, setDraftByPci] = useState<Record<string, DraftRow>>({});
	const [defaultGateway, setDefaultGateway] = useState('');
	const [unlocked, setUnlocked] = useState(false);

	const hydrate = useCallback((data: InterfacesIpResp) => {
		setResp(data);
		const nextDraft: Record<string, DraftRow> = {};
		for (const row of data.interfaces ?? []) {
			nextDraft[row.pci] = {
				mode: row.mode === 'dhcp' ? 'dhcp' : 'static',
				ipv4: row.ipv4 ?? '',
				ipv6: row.ipv6 ?? '',
			};
		}
		setDraftByPci(nextDraft);
		setDefaultGateway(data.default_gateway ?? '');
		if (!data.controller_managed_bak) {
			setUnlocked(true);
		}
	}, []);

	const load = useCallback(async () => {
		const { data } = await api.get<InterfacesIpResp>('/interfaces/ip');
		if (!data?.ok) throw new Error(data?.error || '读取失败');
		hydrate(data);
	}, [hydrate]);

	useEffect(() => {
		let cancelled = false;
		(async () => {
			setLoading(true);
			setError(null);
			try {
				const { data } = await api.get<InterfacesIpResp>('/interfaces/ip');
				if (cancelled) return;
				if (!data?.ok) throw new Error(data?.error || '读取失败');
				hydrate(data);
				setUnlocked(!data.controller_managed_bak);
			} catch (e) {
				if (!cancelled) setError(e instanceof Error ? e.message : '加载失败');
			} finally {
				if (!cancelled) setLoading(false);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [hydrate]);

	const nicRolesEditor = useConfigFileEditor({
		load: async () => {
			const { data } = await api.get<{ ok: boolean; content?: string; error?: string }>('/nic_roles_conf');
			if (!data?.ok) throw new Error(data?.error || '读取失败');
			return String(data.content ?? '');
		},
		save: async (content) => {
			const { data } = await api.post<{ ok: boolean; error?: string }>('/nic_roles_conf', { content });
			if (!data?.ok) throw new Error(data?.error || '保存失败');
		},
		onSaved: async () => {
			await load();
		},
	});

	const handleUnlock = () => {
		modal.confirm({
			title: '解锁本地编辑？',
			content:
				'当前设备检测到控制器下发配置（.bak）。本地修改业务口 IP/DHCP 或默认路由会造成控制器账本漂移，并可能在下次同步时被控制器覆盖。确认继续解锁编辑？',
			okText: '确认解锁',
			okType: 'danger',
			cancelText: '保持只读',
			onOk: () => setUnlocked(true),
		});
	};

	const handleSave = async () => {
		if (!resp) return;
		setSaving(true);
		setError(null);
		try {
			const interfaces = (resp.interfaces ?? []).map((row) => {
				const d = draftByPci[row.pci] ?? { mode: row.mode, ipv4: row.ipv4, ipv6: row.ipv6 };
				return {
					pci: row.pci,
					mode: d.mode,
					ipv4: d.mode === 'dhcp' ? '' : d.ipv4.trim(),
					ipv6: d.ipv6.trim(),
				};
			});
			const { data } = await api.post<{ ok: boolean; error?: string }>('/interfaces/ip/apply', {
				interfaces,
				default_gateway: defaultGateway.trim(),
			});
			if (!data?.ok) throw new Error(data?.error || '配置失败');
			message.success('已保存并应用业务口配置');
			await load();
		} catch (e) {
			const err = e as { response?: { data?: { error?: string } }; message?: string };
			setError(err?.response?.data?.error || err?.message || '配置失败');
		} finally {
			setSaving(false);
		}
	};

	if (loading) {
		return (
			<PageStack>
				<PageHeader title="设置网口IP" description={SET_IP_PAGE_DESC} />
				<ContentBlock>
					<Card variant="padded">
						<Spin />
					</Card>
				</ContentBlock>
			</PageStack>
		);
	}

	if (!resp) {
		return (
			<PageStack>
				<PageHeader title="设置网口IP" description={SET_IP_PAGE_DESC} />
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

	const isLocked = Boolean(resp.controller_managed_bak && !unlocked);
	const canEdit = Boolean(resp.nics_initialized && !isLocked && !saving);

	return (
		<>
			<PageStack>
				<PageHeader title="设置网口IP" description={SET_IP_PAGE_DESC} />

				{resp.controller_managed_bak ? (
					<Alert
						type={isLocked ? 'warning' : 'error'}
						showIcon
						icon={isLocked ? <LockOutlined /> : <UnlockOutlined />}
						message={
							isLocked
								? '当前设备已有控制器下发配置（默认只读锁屏）'
								: '已临时解锁本地编辑（注意控制器账本漂移风险）'
						}
						description={`检测到 /rhos/etc/agent/download/ 下存在：${resp.controller_bak_files.join('、')}。本地修改可能造成账本漂移并在下次同步时被控制器覆盖。`}
						action={
							isLocked ? (
								<Button danger onClick={handleUnlock}>
									解锁本地编辑
								</Button>
							) : (
								<Button onClick={() => setUnlocked(false)}>重新锁定</Button>
							)
						}
					/>
				) : null}

				{!resp.nics_initialized || resp.interfaces.length === 0 ? (
					<ContentBlock>
						<Card variant="padded">
							<Alert
								type="info"
								showIcon
								message="当前业务口池为空"
								description="请先在「业务网卡管理」中接管至少一块业务网卡后再配置 IP 或 DHCP。"
								action={
									<Button type="primary" onClick={() => navigate('/device/nics')}>
										前往业务网卡管理
									</Button>
								}
							/>
						</Card>
					</ContentBlock>
				) : (
					<>
						<ContentBlock>
							<BlockHeader
								title={`已接管业务口列表（${resp.interfaces.length} 块）`}
								action={
									<Button type="primary" loading={saving} disabled={!canEdit} onClick={() => void handleSave()}>
										保存并应用
									</Button>
								}
							/>
							<Card variant="list">
								<List
									split
									className="app-settings-list"
									dataSource={resp.interfaces}
									renderItem={(row) => {
										const d = draftByPci[row.pci] ?? { mode: row.mode, ipv4: row.ipv4, ipv6: row.ipv6 };
										const descParts = [`PCI ${row.pci}`];
										if (row.state && row.state !== '-') descParts.push(row.state);
										if (row.speed_grade && row.speed_grade !== 'unknown') descParts.push(row.speed_grade);
										return (
											<List.Item
												key={row.pci}
												extra={
													<Space direction="vertical" size={6} style={{ width: 320 }}>
														<Segmented<'static' | 'dhcp'>
															block
															disabled={!canEdit}
															value={d.mode}
															options={[
																{ label: '静态', value: 'static' },
																{ label: 'DHCP', value: 'dhcp' },
															]}
															onChange={(nextMode) =>
																setDraftByPci((prev) => ({
																	...prev,
																	[row.pci]: {
																		...d,
																		mode: nextMode,
																		...(nextMode === 'dhcp' ? { ipv4: '' } : {}),
																	},
																}))
															}
														/>
														<Input
															className="app-settings-list-input"
															disabled={!canEdit || d.mode === 'dhcp'}
															placeholder={d.mode === 'dhcp' ? '已启用 DHCP 自动获取' : 'IPv4 例如 10.0.0.2/24'}
															value={d.mode === 'dhcp' ? '' : d.ipv4}
															onChange={(e) =>
																setDraftByPci((prev) => ({
																	...prev,
																	[row.pci]: { ...d, ipv4: e.target.value },
																}))
															}
														/>
														<Input
															className="app-settings-list-input"
															disabled={!canEdit}
															placeholder="IPv6 例如 2100::100/64（留空则清除）"
															value={d.ipv6}
															onChange={(e) =>
																setDraftByPci((prev) => ({
																	...prev,
																	[row.pci]: { ...d, ipv6: e.target.value },
																}))
															}
														/>
													</Space>
												}
											>
												<List.Item.Meta
													title={
														<Space size={8}>
															<span>{row.ifname}</span>
															{d.mode === 'dhcp' ? <Tag color="blue">DHCP</Tag> : null}
														</Space>
													}
													description={descParts.join(' · ')}
												/>
											</List.Item>
										);
									}}
								/>
							</Card>
						</ContentBlock>

						<ContentBlock>
							<BlockHeader title="默认路由 / 网关" />
							<Card variant="list">
								<List
									split
									className="app-settings-list"
									dataSource={[{ key: 'gw' }]}
									renderItem={() => (
										<List.Item
											key="gw"
											extra={
												<Input
													className="app-settings-list-input"
													style={{ width: 320 }}
													disabled={!canEdit}
													placeholder="例如 10.0.0.1（留空则清除）"
													value={defaultGateway}
													onChange={(e) => setDefaultGateway(e.target.value)}
												/>
											}
										>
											<List.Item.Meta
												title="IPv4 默认路由网关"
												description="下发为 ip route 0.0.0.0/0 via <网关>；留空保存将清除现有默认路由。"
											/>
										</List.Item>
									)}
								/>
								{error ? (
									<div style={{ padding: '12px 20px 16px', borderTop: '1px solid var(--app-border)' }}>
										<Typography.Paragraph type="danger" style={{ margin: 0 }}>
											{error}
										</Typography.Paragraph>
									</div>
								) : null}
							</Card>
						</ContentBlock>
					</>
				)}

				<ContentBlock>
					<BlockHeader title="配置文件" />
					<Card variant="list">
						<List
							split
							className="app-settings-list"
							dataSource={[
								{
									key: 'nic_roles',
									title: 'nic_roles.conf',
									onClick: nicRolesEditor.openDrawer,
								},
							]}
							renderItem={(item) => (
								<List.Item
									key={item.key}
									className="app-settings-list-item-clickable"
									onClick={item.onClick}
									extra={<RightOutlined className="app-settings-list-chevron" aria-hidden />}
								>
									<span className="app-settings-list-filename">{item.title}</span>
								</List.Item>
							)}
						/>
					</Card>
				</ContentBlock>
			</PageStack>

			<ConfigFileDrawer
				open={nicRolesEditor.open}
				onClose={nicRolesEditor.closeDrawer}
				fileName="nic_roles.conf"
				filePath="/usr/local/src/vrconf/nic_roles.conf"
				hint="一般不需要修改；如无特殊需求请勿改动。"
				loading={nicRolesEditor.loading}
				editing={nicRolesEditor.editing}
				error={nicRolesEditor.error}
				content={nicRolesEditor.content}
				draft={nicRolesEditor.draft}
				onRefresh={() => void nicRolesEditor.reload()}
				onEdit={nicRolesEditor.startEdit}
				onSave={() => void nicRolesEditor.save()}
				onCancelEdit={nicRolesEditor.cancelEdit}
				onDraftChange={nicRolesEditor.setDraft}
			/>
		</>
	);
}
