import { RightOutlined } from '@ant-design/icons';
import { List, Space, Spin, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../../api/client';
import { BlockHeader } from '../../../components/BlockHeader';
import { Card } from '../../../components/Card';
import { ConfigFileDrawer } from '../../../components/ConfigFileDrawer';
import { ContentBlock } from '../../../components/ContentBlock';
import { PageHeader } from '../../../components/PageHeader';
import { PageStack } from '../../../components/PageStack';
import { useConfigFileEditor } from '../../../hooks/useConfigFileEditor';
import { MgmtRoutesCard } from './MgmtRoutesCard';
import {
	buildProtectedMgmtEntries,
	type ProtectedMgmtEntry,
	type ProtectedMgmtStatusLike,
} from './nicRoleResolve';

type StatusResp = ProtectedMgmtStatusLike & {
	mgmt_separated?: boolean;
};

export function MgmtNicsPage() {
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<StatusResp | null>(null);

	const mgmtRoutesEditor = useConfigFileEditor({
		load: async () => {
			const { data } = await api.get<{ ok: boolean; content?: string; error?: string }>('/sys/mgmt-routes/file');
			if (!data?.ok) throw new Error(data?.error || '加载失败');
			return String(data.content ?? '');
		},
		save: async () => undefined,
	});

	const loadStatus = useCallback(async (opts?: { silent?: boolean }) => {
		if (!opts?.silent) setLoading(true);
		setError(null);
		try {
			const { data } = await api.get<StatusResp>('/status');
			setStatus(data);
		} catch (e) {
			setError(e instanceof Error ? e.message : '加载失败');
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadStatus();
	}, [loadStatus]);

	const protectedEntries = useMemo(() => buildProtectedMgmtEntries(status), [status]);

	const columns: ColumnsType<ProtectedMgmtEntry> = [
		{
			title: '身份',
			dataIndex: 'tagText',
			width: 150,
			render: (text: string, row) => (
				<Tag color={row.tagColor} style={{ marginInlineEnd: 0 }}>
					{text}
				</Tag>
			),
		},
		{
			title: '系统网口',
			dataIndex: 'osIfname',
			width: 110,
			render: (v: string) => <span className="app-ui-mono">{v}</span>,
		},
		{
			title: 'PCI 地址',
			dataIndex: 'pci',
			width: 140,
			render: (v: string) => <span className="app-ui-mono">{v}</span>,
		},
		{
			title: 'MAC 地址',
			dataIndex: 'mac',
			width: 160,
			render: (v: string) => <span className="app-ui-mono">{v}</span>,
		},
		{
			title: '当前地址',
			dataIndex: 'ip',
			width: 155,
			render: (v: string) =>
				v ? (
					<span className="app-ui-mono">{v}</span>
				) : (
					<Typography.Text type="secondary">-</Typography.Text>
				),
		},
		{
			title: '保护说明',
			key: 'note',
			render: (_, row) => (
				<Typography.Text type="secondary" style={{ fontSize: 12 }}>
					{row.note || '系统自动保护，不可用于业务转发'}
				</Typography.Text>
			),
		},
	];

	const pageDescription =
		'查看管理口、PaaS 访问口及控制器通信口的保护状态，并可按需配置管理口静态路由。';

	const isSeparated = Boolean(
		status?.mgmt_separated ||
			(status?.mgmt_pci && status?.control_plane_pci && status.control_plane_pci !== status.mgmt_pci),
	);

	return (
		<>
			<PageStack>
				<PageHeader title="管理网卡" description={pageDescription} />

				<ContentBlock>
					<BlockHeader title="管理网卡概览（系统自动保护）" />
					<Card variant="padded">
						<Spin spinning={loading}>
							{error ? (
								<Typography.Paragraph type="danger" style={{ marginTop: 0, marginBottom: 12 }}>
									{error}
								</Typography.Paragraph>
							) : null}

							{status ? (
								<Space size={8} wrap style={{ marginBottom: 12 }}>
									<Tag color={isSeparated ? 'blue' : 'default'} style={{ marginInlineEnd: 0 }}>
										{isSeparated ? '访问口 / 控制器双口分离' : '单口管理'}
									</Tag>
									{status.reported_management_ip ? (
										<Tag color="green" style={{ marginInlineEnd: 0 }}>
											上报管理 IP：{status.reported_management_ip}
										</Tag>
									) : null}
								</Space>
							) : null}

							<Table<ProtectedMgmtEntry>
								rowKey="pci"
								size="small"
								pagination={false}
								dataSource={protectedEntries}
								columns={columns}
								locale={{
									emptyText: '未检测到管理网卡信息。',
								}}
							/>
						</Spin>
					</Card>
				</ContentBlock>

				<MgmtRoutesCard onRoutesChanged={() => void loadStatus({ silent: true })} />

				<ContentBlock>
					<BlockHeader title="配置文件" />
					<Card variant="list">
						<List
							split
							className="app-settings-list"
							dataSource={[
								{
									key: 'mgmt_routes',
									title: 'mgmt_routes.json',
									onClick: mgmtRoutesEditor.openDrawer,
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
				open={mgmtRoutesEditor.open}
				onClose={mgmtRoutesEditor.closeDrawer}
				readOnly
				fileName="mgmt_routes.json"
				filePath="/usr/local/src/vrconf/mgmt_routes.json"
				hint="由上方「管理口静态路由」自动维护持久化；仅供只读排查，请勿直接改盘。"
				loading={mgmtRoutesEditor.loading}
				editing={mgmtRoutesEditor.editing}
				error={mgmtRoutesEditor.error}
				content={mgmtRoutesEditor.content}
				draft={mgmtRoutesEditor.draft}
				emptyText="（暂未配置管理口静态路由）"
				onRefresh={() => void mgmtRoutesEditor.reload()}
				onEdit={mgmtRoutesEditor.startEdit}
				onSave={() => void mgmtRoutesEditor.save()}
				onCancelEdit={mgmtRoutesEditor.cancelEdit}
				onDraftChange={mgmtRoutesEditor.setDraft}
			/>
		</>
	);
}
