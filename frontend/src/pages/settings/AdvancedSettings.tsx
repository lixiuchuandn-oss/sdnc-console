import React, { useCallback, useEffect, useState } from 'react';
import { Card, Descriptions, Button, Tag, Typography, Skeleton } from 'antd';
import { ApiOutlined, ReloadOutlined } from '@ant-design/icons';
import { getCsmctlIntegrationStatus, type CsmctlIntegrationStatus } from '../../services/systemApi';
import PageContainer from '../../components/PageContainer';

const SOURCE_LABEL: Record<CsmctlIntegrationStatus['source'], string> = {
  env: '环境变量 CSMCTL_ADDRESS',
  default: '内置默认值',
  none: '未配置',
};

const AdvancedSettings: React.FC = () => {
  const [status, setStatus] = useState<CsmctlIntegrationStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      setStatus(await getCsmctlIntegrationStatus());
    } catch (e: any) {
      setLoadError(e?.message || '读取失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <PageContainer asCard={false} titleLevel={3}>
      <style>{`
        .advanced-settings-cards > .ant-card {
          box-shadow: 0 2px 8px rgba(0, 0, 0, 0.08);
        }
      `}</style>
      <div className="advanced-settings-cards" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <Card
          title={<span><ApiOutlined style={{ marginRight: 8 }} /> SDN 控制器</span>}
          extra={<Button icon={<ReloadOutlined />} loading={loading} onClick={() => { void load(); }} />}
          style={{ marginBottom: 24 }}
        >
          {loading && !status ? (
            <Skeleton active paragraph={{ rows: 3 }} />
          ) : !status ? (
            <Typography.Text type="danger">{loadError || '读取失败'}</Typography.Text>
          ) : (
            <>
              {loadError ? (
                <Typography.Paragraph type="danger" style={{ marginBottom: 12 }}>
                  {loadError}
                </Typography.Paragraph>
              ) : null}
              <Descriptions column={1} size="small" bordered style={{ maxWidth: 640 }}>
                <Descriptions.Item label="生效地址">
                  <Typography.Text copyable={!!status?.address}>{status?.address || '—'}</Typography.Text>
                </Descriptions.Item>
                <Descriptions.Item label="来源">
                  {status ? SOURCE_LABEL[status.source] : '—'}
                </Descriptions.Item>
                <Descriptions.Item label="连通性">
                  {status?.reachable ? (
                    <Tag color="green">可达{status.httpStatus ? `（HTTP ${status.httpStatus}）` : ''}</Tag>
                  ) : (
                    <>
                      <Tag color="red">不可达</Tag>
                      {status?.error ? <Typography.Text type="secondary">{status.error}</Typography.Text> : null}
                    </>
                  )}
                </Descriptions.Item>
              </Descriptions>
            </>
          )}
          <Typography.Paragraph type="secondary" style={{ marginTop: 12, marginBottom: 0 }}>
            地址由部署环境变量 <Typography.Text code>CSMCTL_ADDRESS</Typography.Text> 决定（容器部署默认
            <Typography.Text code>https://sdnc-csmctl:8016</Typography.Text>）；未设置时使用内置默认
            <Typography.Text code>https://127.0.0.1:8016</Typography.Text>。如需修改，请调整部署的 .env / docker-compose 后重建容器。
          </Typography.Paragraph>
        </Card>
      </div>
    </PageContainer>
  );
};

export default AdvancedSettings;
