import type { RouteSpec } from '../../../routes/RouteSpec';
import {
  buildGroupMenuChildren,
  firstMenuPathInCenter,
  findMenuOpenKeyChainForPath,
  sidebarForPath,
} from './adminLayoutNav';
import { buildAdminPlatformCenters } from './buildAdminPlatformMenu';

describe('adminLayoutNav', () => {
  describe('firstMenuPathInCenter', () => {
    it('取第一项子菜单首个以 / 开头的 key', () => {
      const center = { items: [{ key: '__grp__', children: [{ key: '/admin/a' }, { key: '/admin/b' }] }] };
      expect(firstMenuPathInCenter(center)).toBe('/admin/a');
    });
    it('第一项无子菜单时取其自身 key', () => {
      expect(firstMenuPathInCenter({ items: [{ key: '/admin/solo' }] })).toBe('/admin/solo');
    });
    it('非 / 开头返回 null', () => {
      expect(firstMenuPathInCenter({ items: [{ key: '__grp__' }] })).toBeNull();
      expect(firstMenuPathInCenter({ items: [] })).toBeNull();
    });
    it('跳过 disabled 项与 disabled 子项；全部禁用返回 null', () => {
      expect(
        firstMenuPathInCenter({
          items: [
            { key: '/admin/disabled-1', disabled: true },
            {
              key: '__grp__',
              children: [
                { key: '/admin/sub-disabled', disabled: true },
                { key: '/admin/sub-enabled' },
              ],
            },
          ],
        }),
      ).toBe('/admin/sub-enabled');
      expect(
        firstMenuPathInCenter({
          items: [
            { key: '/admin/disabled-only', disabled: true },
            { key: '__grp__', disabled: true, children: [{ key: '/admin/hidden-under-disabled' }] },
          ],
        }),
      ).toBeNull();
    });
  });

  describe('findMenuOpenKeyChainForPath', () => {
    const items = [
      {
        key: '__sub__root',
        children: [
          { key: '/admin/list' },
          { key: '__sub__inner', children: [{ key: '/admin/deep' }] },
        ],
      },
    ];
    it('命中浅层返回其祖先链', () => {
      expect(findMenuOpenKeyChainForPath(items, '/admin/list')).toEqual(['__sub__root']);
    });
    it('命中深层返回完整祖先链', () => {
      expect(findMenuOpenKeyChainForPath(items, '/admin/deep')).toEqual(['__sub__root', '__sub__inner']);
    });
    it('未命中返回 null', () => {
      expect(findMenuOpenKeyChainForPath(items, '/admin/none')).toBeNull();
      expect(findMenuOpenKeyChainForPath(undefined, '/x')).toBeNull();
    });
  });

  describe('sidebarForPath (SDNC)', () => {
    it('互联/安全面 → SDN', () => {
      expect(sidebarForPath('/zzz/interconnect/x')).toBe('/admin/cen_sdn');
      expect(sidebarForPath('/zzz/sec-mgr-plane/x')).toBe('/admin/cen_sdn');
    });
    it('设置 → 系统设置', () => {
      expect(sidebarForPath('/zzz/settings/x')).toBe('/admin/cen_settings');
      expect(sidebarForPath('/zzz/access/roles')).toBe('/admin/cen_settings');
    });
    it('未知路径回退到 SDN', () => {
      expect(sidebarForPath('/zzz/unknown/x')).toBe('/admin/cen_sdn');
    });
  });

  describe('menuDisabled', () => {
    it('buildGroupMenuChildren 仅在 menuDisabled 为 true 时附加 disabled: true（含无子项与有子项）', () => {
      const specs: RouteSpec[] = [
        { id: 'enabled', path: '/admin/enabled', element: 'E', title: '可用项', order: 1 },
        {
          id: 'disabled-leaf',
          path: '/admin/disabled-leaf',
          element: 'D',
          title: '置灰单项',
          order: 2,
          menuDisabled: true,
        },
        {
          id: 'disabled-parent',
          path: '/admin/disabled-parent',
          element: 'P',
          title: '置灰父项',
          order: 3,
          menuDisabled: true,
        },
        {
          id: 'disabled-child',
          path: '/admin/disabled-parent/child',
          element: 'C',
          title: '置灰子项',
          parentId: 'disabled-parent',
          order: 1,
          menuDisabled: true,
        },
      ];

      const items = buildGroupMenuChildren(specs);
      expect(items[0]).not.toHaveProperty('disabled');
      expect(items[1]).toMatchObject({ key: '/admin/disabled-leaf', disabled: true });
      expect(items[2]).toMatchObject({
        key: '__sub__disabled-parent',
        disabled: true,
        children: [
          { key: '/admin/disabled-parent', disabled: true },
          { key: '/admin/disabled-parent/child', disabled: true },
        ],
      });
    });

    // TEMP(yundi): 锁定 yundi 分支 4 个侧栏菜单置灰状态，后续主线放开时随分支标记一并移除
    it('buildAdminPlatformCenters 在 SDNCC 中仅置灰 RR/IPsec/ACL/NAT 菜单', () => {
      const centers = buildAdminPlatformCenters();
      const sdnCenter = centers.find((c) => c.key === '/admin/cen_sdn');
      expect(sdnCenter).toBeDefined();

      const byKey = new Map((sdnCenter?.items || []).map((it) => [String(it.key), it]));
      for (const path of [
        '/admin/interconnect/rr-domains',
        '/admin/interconnect/ipsec',
        '/admin/interconnect/acl',
        '/admin/interconnect/nat',
      ]) {
        expect(byKey.get(path)?.disabled).toBe(true);
      }
      for (const path of [
        '/admin/interconnect/vr',
        '/admin/interconnect/ha-groups',
        '/admin/interconnect/srv6',
      ]) {
        expect(byKey.get(path)?.disabled).toBeUndefined();
      }
    });
  });
});
