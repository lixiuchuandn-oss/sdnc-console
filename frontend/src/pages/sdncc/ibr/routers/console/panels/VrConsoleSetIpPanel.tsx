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
				'当前设备已由控制器下发业务配置。本地修改网口 IP 或 DHCP 模式可能导致与控制器配置不一致，并在下次同步时被控制器覆盖。确认解锁本地编辑？',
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
					message={
						bakLocked
							? '当前设备已由控制器统一下发配置（默认只读保护）'
							: '已临时解锁本地编辑（可能与控制器配置不一致）'
					}
					description="建议在控制器侧统一修改业务网口地址；如确需应急本地修改，请先解锁，修改内容在下次控制器同步时可能被覆盖。"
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
					<Typography.Text className="ibr-console-ops-section-title">已接管业务网卡</Typography.Text>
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
							暂未接管业务网卡，请先在「业务网卡」中接管至少一块业务网卡。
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
