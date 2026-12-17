import type { AdminSidebarCenter } from '../AdminSidebar';
import { buildPageSearchEntries } from './buildPageSearchEntries';

function center(
  key: string,
  label: string,
  items: AdminSidebarCenter['items'],
): AdminSidebarCenter {
  return { key, label, items };
}

describe('buildPageSearchEntries', () => {
  it('扁平菜单项生成搜索条目', () => {
    const entries = buildPageSearchEntries([
      center('cen', '多云', [
        { key: '/admin/pools', label: '资源池', icon: null },
      ]),
    ]);

    expect(entries).toEqual([
      {
        path: '/admin/pools',
        title: '资源池 多云',
        icon: null,
        label: '资源池',
        group: '多云',
      },
    ]);
  });

  it('SDNCC 等平台扁平菜单：仅顶层 path 条目', () => {
    const entries = buildPageSearchEntries([
      center('/admin/cen_sdn', 'IBR 控制台', [
        { key: '/admin/interconnect/vr', label: 'IBR实例', icon: null },
        { key: '/admin/interconnect/srv6', label: 'SRv6隧道', icon: null },
      ]),
    ]);

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      path: '/admin/interconnect/vr',
      label: 'IBR实例',
      group: 'IBR 控制台',
      title: 'IBR实例 IBR 控制台',
    });
  });

  it('SETTINGS 平台走 items 直推（无 children 分组）', () => {
    const entries = buildPageSearchEntries([
      center('/admin/cen_settings', '系统设置', [
        { key: '/admin/settings/users', label: '用户', icon: null },
      ]),
    ]);

    expect(entries[0]).toMatchObject({
      path: '/admin/settings/users',
      label: '用户',
      group: '系统设置',
    });
  });

  it('忽略非 / 开头 path', () => {
    const entries = buildPageSearchEntries([
      center('cen', '多云', [{ key: 'invalid', label: '无效', icon: null }]),
    ]);
    expect(entries).toHaveLength(0);
  });

  // TEMP(yundi): 侧栏置灰菜单需从 Ctrl+K / 顶栏全局搜索中排除（SDNCC 与 SETTINGS 均适用）
  it('排除侧栏 disabled: true 的菜单项，保留正常启用项', () => {
    const entries = buildPageSearchEntries([
      center('/admin/cen_sdn', 'IBR 控制台', [
        { key: '/admin/interconnect/vr', label: 'IBR实例', icon: null },
        { key: '/admin/interconnect/rr-domains', label: 'RR反射域', icon: null, disabled: true },
        { key: '/admin/interconnect/ipsec', label: 'IPsecVPN', icon: null, disabled: true },
        { key: '/admin/interconnect/acl', label: 'ACL 访问控制', icon: null, disabled: true },
        { key: '/admin/interconnect/nat', label: 'NAT 转换', icon: null, disabled: true },
      ]),
      center('/admin/cen_settings', '系统设置', [
        { key: '/admin/settings/general', label: '界面设置', icon: null },
        { key: '/admin/settings/disabled', label: '禁用设置', icon: null, disabled: true },
      ]),
    ]);

    expect(entries.map((e) => e.path)).toEqual([
      '/admin/interconnect/vr',
      '/admin/settings/general',
    ]);
  });
});
