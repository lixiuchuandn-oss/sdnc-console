import { canAccessAdminPath, findFirstAccessibleAdminPath } from './adminAccessFallback';

// TEMP(yundi): 锁定 yundi 分支 4 个置灰模块的路径拦截与回退避让逻辑，后续主线放开时随分支标记一并移除
describe('adminAccessFallback (TEMP yundi menuDisabled)', () => {
  it('canAccessAdminPath 拦截全部置灰路由（含 super_admin），放行正常模块', () => {
    const superAdmin = { role: 'super_admin' };
    for (const path of [
      '/admin/interconnect/rr-domains',
      '/admin/interconnect/ipsec',
      '/admin/interconnect/ipsec/create',
      '/admin/interconnect/ipsec/123/edit',
      '/admin/interconnect/acl',
      '/admin/interconnect/nat',
    ]) {
      expect(canAccessAdminPath(path, superAdmin)).toBe(false);
    }

    for (const path of [
      '/admin/interconnect/vr',
      '/admin/interconnect/ha-groups',
      '/admin/interconnect/srv6',
    ]) {
      expect(canAccessAdminPath(path, superAdmin)).toBe(true);
    }
  });

  it('findFirstAccessibleAdminPath 跳过禁用模块，避免重定向死循环', () => {
    expect(
      findFirstAccessibleAdminPath({
        role: 'admin',
        permissions: ['networks.acl:read', 'networks.srv6:read'],
      }),
    ).toBe('/admin/interconnect/srv6');

    expect(
      findFirstAccessibleAdminPath({
        role: 'admin',
        permissions: ['networks.acl:read'],
      }),
    ).toBe('/admin/coming-soon');
  });
});
