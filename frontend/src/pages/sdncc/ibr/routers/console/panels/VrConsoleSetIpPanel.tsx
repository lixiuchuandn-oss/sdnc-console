import React, { useCallback, useEffect, useState } from 'react';
import { LockOutlined, ReloadOutlined, UnlockOutlined } from '@ant-design/icons';
import { Alert, Button, Input, Modal, Segmented, Space, Spin, Tag, Typography, message } from 'antd';
import { getApiErrorMessage } from '../../../../../../services/api';
import {
	applyIbrDeviceInterfacesIp,
	fetchIbrDeviceInterfacesIp,
	type IbrDeviceInterfacesIpResp,
} from '../../../../../../services/ibrDeviceOpsApi';
import { useIbrConsoleWritePermission } from '../lib/useIbrConsoleWritePermission';
import { VrConsoleNoDevicePanel } from './VrConsoleNoDevicePanel';

type Props = {
	vrUuid: string;
	managementIp: string;
};

type DraftRow = {
	mode: 'static' | 'dhcp';
	ipv4: string;
	ipv6: string;
};

export const VrConsoleSetIpPanel: React.FC<Props> = ({ vrUuid, managementIp }) => {
	const canWrite = useIbrConsoleWritePermission('networks.vr-config:write');

	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [saving, setSaving] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [applyError, setApplyError] = useState<string | null>(null);
	const [applyLogs, setApplyLogs] = useState<string[]>([]);
	const [resp, setResp] = useState<IbrDeviceInterfacesIpResp | null>(null);
	const [draftByPci, setDraftByPci] = useState<Record<string, DraftRow>>({});
	const [defaultGateway, setDefaultGateway] = useState('');
	const [unlocked, setUnlocked] = useState(false);

	const hydrate = useCallback((data: IbrDeviceInterfacesIpResp) => {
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

	const loadData = useCallback(
		async (resetUnlock = false) => {
			setRefreshing(true);
			setLoadError(null);
			try {
				const data = await fetchIbrDeviceInterfacesIp(vrUuid, { skipCache: true });
				if (!data?.ok) throw new Error(data?.error || '读取失败');
				hydrate(data);
				if (resetUnlock) setUnlocked(!data.controller_managed_bak);
			} catch (e) {
				setLoadError(getApiErrorMessage(e, '加载业务口 IP 配置失败'));
			} finally {
				setLoading(false);
				setRefreshing(false);
			}
		},
		[vrUuid, hydrate],
	);

	useEffect(() => {
		setLoading(true);
		void loadData(true);
	}, [loadData]);

	const handleUnlock = () => {
		Modal.confirm({
			title: '解锁本地编辑？',
			content:
				'当前设备检测到控制器下发配置（.bak）。本地修改业务口 IP/DHCP 或默认路由会造成账本漂移，并可能在下次同步时被控制器覆盖。确认继续解锁编辑？',
			okText: '确认解锁',
			cancelText: '保持只读',
			okButtonProps: { danger: true },
			onOk: () => setUnlocked(true),
		});
	};

	const handleApply = async () => {
		if (!resp || !canWrite) return;
		setSaving(true);
		setApplyError(null);
		setApplyLogs([]);
		try {
			const payload = {
				interfaces: (resp.interfaces ?? []).map((row) => {
					const draft = draftByPci[row.pci] ?? { mode: row.mode, ipv4: row.ipv4, ipv6: row.ipv6 };
					return {
						pci: row.pci,
						mode: draft.mode,
						ipv4: draft.mode === 'static' ? draft.ipv4.trim() : '',
						ipv6: draft.ipv6.trim(),
					};
				}),
				default_gateway: defaultGateway.trim() || null,
			};
			const out = await applyIbrDeviceInterfacesIp(vrUuid, payload);
			if (!out?.ok) throw new Error(out?.error || '应用失败');
			setApplyLogs(Array.isArray(out.logs) ? out.logs.map(String) : []);
			message.success('业务口 IP 配置已应用');
			await loadData(false);
		} catch (e) {
			setApplyError(getApiErrorMessage(e, '配置失败'));
		} finally {
			setSaving(false);
		}
	};

	if (!managementIp) return <VrConsoleNoDevicePanel />;

	if (loading && !resp) {
		return (
			<div className="ibr-console-ops-panel">
				<div className="ibr-console-ops-loading">
					<Spin tip="加载业务口 IP 配置…" />
				</div>
			</div>
		);
	}

	if (!resp) {
		return (
			<div className="ibr-console-ops-panel">
				<div className="ibr-console-ops-section">
					<Typography.Paragraph type="danger" className="ibr-console-ops-error">
						{loadError ?? '无法加载状态'}
					</Typography.Paragraph>
					<Button onClick={() => void loadData(true)}>重试</Button>
				</div>
			</div>
		);
	}

	const bakLocked = Boolean(resp.controller_managed_bak && !unlocked);
	const readOnly = !canWrite || bakLocked || !resp.nics_initialized;

	return (
		<div className="ibr-console-ops-panel">
			{resp.controller_managed_bak ? (
				<Alert
					type={bakLocked ? 'warning' : 'error'}
					showIcon
					icon={bakLocked ? <LockOutlined /> : <UnlockOutlined />}
					style={{ marginBottom: 12 }}
					message={bakLocked ? '当前设备存在控制器下发配置（默认只读锁屏）' : '已解锁本地编辑（注意控制器账本漂移风险）'}
					description={`检测到：${(resp.controller_bak_files ?? []).join(', ') || '*.bak'}。`}
					action={
						canWrite ? (
							bakLocked ? (
								<Button size="small" danger onClick={handleUnlock}>
									解锁编辑
								</Button>
							) : (
								<Button size="small" onClick={() => setUnlocked(false)}>
									恢复锁定
								</Button>
							)
						) : null
					}
				/>
			) : null}

			<div className="ibr-console-ops-section">
				<div className="ibr-console-ops-section-head">
					<Typography.Text className="ibr-console-ops-section-title">已接管业务口列表</Typography.Text>
					<Space size={8}>
						<Button
							type="text"
							className="ibr-console-ops-text-btn"
							icon={<ReloadOutlined spin={refreshing} />}
							onClick={() => void loadData(false)}
							disabled={refreshing || saving}
						>
							刷新
						</Button>
						{canWrite ? (
							<Button
								type="primary"
								loading={saving}
								disabled={readOnly || refreshing}
								onClick={() => void handleApply()}
							>
								保存并应用
							</Button>
						) : null}
					</Space>
				</div>

				<div className="ibr-console-ops-card">
					{!resp.nics_initialized || (resp.interfaces ?? []).length === 0 ? (
						<Typography.Paragraph type="warning" className="ibr-console-ops-hint">
							当前尚未接管任何业务口，请先在「业务网卡管理」中纳管网卡。
						</Typography.Paragraph>
					) : (
						<div className="ibr-console-set-ip-rows">
							{resp.interfaces.map((row) => {
								const draft = draftByPci[row.pci] ?? { mode: row.mode, ipv4: row.ipv4, ipv6: row.ipv6 };
								return (
									<div key={row.pci} className="ibr-console-set-ip-row">
										<div className="ibr-console-set-ip-row-meta">
											<div className="ibr-console-set-ip-row-title">
												{row.ifname} <Tag>{row.pci}</Tag>
											</div>
											<div className="ibr-console-set-ip-row-desc">
												{row.speed_grade && row.speed_grade !== 'unknown' ? row.speed_grade : row.state}
											</div>
										</div>
										<Space size={8} wrap align="center">
											<Segmented
												size="small"
												disabled={readOnly || saving}
												value={draft.mode}
												options={[
													{ label: '静态', value: 'static' },
													{ label: 'DHCP', value: 'dhcp' },
												]}
												onChange={(val) =>
													setDraftByPci((prev) => ({
														...prev,
														[row.pci]: { ...draft, mode: val as 'static' | 'dhcp' },
													}))
												}
											/>
											<Input
												className="ibr-console-ops-input"
												style={{ width: 170 }}
												placeholder={draft.mode === 'dhcp' ? 'DHCP 自动获取' : 'IPv4 CIDR 如 10.0.0.2/24'}
												disabled={readOnly || saving || draft.mode === 'dhcp'}
												value={draft.mode === 'dhcp' ? '' : draft.ipv4}
												onChange={(e) =>
													setDraftByPci((prev) => ({
														...prev,
														[row.pci]: { ...draft, ipv4: e.target.value },
													}))
												}
											/>
											<Input
												className="ibr-console-ops-input"
												style={{ width: 190 }}
												placeholder="IPv6 CIDR（可选）"
												disabled={readOnly || saving}
												value={draft.ipv6}
												onChange={(e) =>
													setDraftByPci((prev) => ({
														...prev,
														[row.pci]: { ...draft, ipv6: e.target.value },
													}))
												}
											/>
										</Space>
									</div>
								);
							})}
						</div>
					)}
				</div>
			</div>

			<div className="ibr-console-ops-section">
				<div className="ibr-console-ops-section-head">
					<Typography.Text className="ibr-console-ops-section-title">默认路由 / 网关</Typography.Text>
				</div>
				<div className="ibr-console-ops-card">
					<Input
						className="ibr-console-ops-input"
						style={{ maxWidth: 280 }}
						placeholder="IPv4 默认网关（如 10.0.0.1），留空清除"
						disabled={readOnly || saving}
						value={defaultGateway}
						onChange={(e) => setDefaultGateway(e.target.value)}
					/>
					{applyError || applyLogs.length > 0 ? (
						<div className="ibr-console-set-ip-result">
							{applyError ? (
								<Typography.Paragraph type="danger" className="ibr-console-ops-error">
									{applyError}
								</Typography.Paragraph>
							) : null}
							{applyLogs.length > 0 ? (
								<pre className="ibr-console-ops-pre ibr-console-ops-pre--inline">{applyLogs.join('\n')}</pre>
							) : null}
						</div>
					) : null}
				</div>
			</div>
		</div>
	);
};
