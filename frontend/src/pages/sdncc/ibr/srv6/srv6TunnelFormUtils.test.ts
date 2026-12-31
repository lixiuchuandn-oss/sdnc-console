import {
  formatSrv6ConflictsForCopy,
  groupSrv6ConflictsBySlot,
  validateSrv6TunnelNameValue,
  type Srv6ConflictItem,
} from './srv6TunnelFormUtils';

describe('srv6TunnelFormUtils', () => {
  describe('validateSrv6TunnelNameValue', () => {
    it('accepts valid ASCII, Chinese, and 64-character names', () => {
      expect(validateSrv6TunnelNameValue('beijing-to-shanghai')).toBeNull();
      expect(validateSrv6TunnelNameValue('ce1_pe1.pe2-ce3')).toBeNull();
      expect(validateSrv6TunnelNameValue('北京-上海_01.隧道')).toBeNull();
      expect(validateSrv6TunnelNameValue('a'.repeat(64))).toBeNull();
      expect(validateSrv6TunnelNameValue('  tunnel-01  ')).toBeNull();
    });

    it('rejects empty, whitespace-only, overlong, and invalid characters', () => {
      expect(validateSrv6TunnelNameValue('')).toBe('请输入隧道名称');
      expect(validateSrv6TunnelNameValue('   ')).toBe('请输入隧道名称');
      expect(validateSrv6TunnelNameValue('a'.repeat(65))).toContain('64');
      expect(validateSrv6TunnelNameValue('a'.repeat(80))).toContain('64');
      expect(validateSrv6TunnelNameValue('测试/隧道#1')).toContain('仅支持中文');
      expect(validateSrv6TunnelNameValue('tunnel 1')).toContain('仅支持中文');
      expect(validateSrv6TunnelNameValue('t@1')).toContain('仅支持中文');
    });

    it('detects case-insensitive duplicate tunnel names', () => {
      expect(validateSrv6TunnelNameValue('Tunnel-A', ['tunnel-a', 'other'])).toBe(
        '已存在同名 SRv6 隧道：Tunnel-A',
      );
      expect(validateSrv6TunnelNameValue('  TUNNEL-A ', ['tunnel-a'])).toBe(
        '已存在同名 SRv6 隧道：TUNNEL-A',
      );
      expect(validateSrv6TunnelNameValue('Tunnel-B', ['tunnel-a'])).toBeNull();
    });
  });

  describe('conflict grouping and copy formatting', () => {
    const sampleConflicts: Srv6ConflictItem[] = [
      { code: 'C-N1', message: 'PE-B：公网 BGP 邻居 2200::200 已被隧道「t0」使用' },
      { code: 'C-N1', slot: 'peA', message: 'PE-A：公网 BGP 邻居 2200::100 已被隧道「t0」使用' },
      { code: 'C-R1', message: 'CE-A：路由冲突 A' },
      { code: 'C-R2', message: 'CE-B：路由冲突 B' },
      { code: 'GEN', message: '未指定槽位的冲突' },
      ...Array.from({ length: 14 }, (_, i) => ({
        code: `C-${i}`,
        message: `PE-A：冲突明细 #${i + 1}`,
      })),
    ];

    it('groups conflicts in endpoint order and strips duplicate slot prefixes', () => {
      const groups = groupSrv6ConflictsBySlot(sampleConflicts);
      expect(groups.map((g) => [g.slot, g.label, g.items.length])).toEqual([
        ['peA', 'PE-A', 15],
        ['peB', 'PE-B', 1],
        ['ceA', 'CE-A', 1],
        ['ceB', 'CE-B', 1],
        ['general', '其它冲突', 1],
      ]);
      expect(groups[0].items[0].displayMessage).toBe('公网 BGP 邻居 2200::100 已被隧道「t0」使用');
      expect(groups[1].items[0].displayMessage).toBe('公网 BGP 邻居 2200::200 已被隧道「t0」使用');
      expect(groups[4].items[0].displayMessage).toBe('未指定槽位的冲突');
    });

    it('formats a readable copyable conflict report', () => {
      const text = formatSrv6ConflictsForCopy(sampleConflicts, 'ce1-pe1-pe2-ce3');
      expect(text).toContain('SRv6 隧道「ce1-pe1-pe2-ce3」配置冲突（共 19 项）');
      expect(text).toContain('[PE-A]（15 项）');
      expect(text).toContain('1. 公网 BGP 邻居 2200::100 已被隧道「t0」使用');
      expect(text).toContain('[其它冲突]（1 项）');
      expect(text).toContain('1. 未指定槽位的冲突');
    });
  });
});
