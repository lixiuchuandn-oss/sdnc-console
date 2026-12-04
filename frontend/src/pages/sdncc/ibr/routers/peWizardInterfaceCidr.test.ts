import { validatePeWizardInterfaceCidr } from './peWizardWanRoutes';

describe('validatePeWizardInterfaceCidr', () => {
  it('IPv4: 带掩码合法', () => {
    expect(validatePeWizardInterfaceCidr('20.1.1.100/24', 'ipv4')).toBeUndefined();
    expect(validatePeWizardInterfaceCidr(' 20.1.1.100/32 ', 'ipv4')).toBeUndefined();
  });

  it('IPv4: 不带掩码 / 掩码越界 / 非法地址被拦截', () => {
    expect(validatePeWizardInterfaceCidr('20.1.1.100', 'ipv4')).toContain('须带掩码');
    expect(validatePeWizardInterfaceCidr('20.1.1.100/33', 'ipv4')).toContain('格式不正确');
    expect(validatePeWizardInterfaceCidr('20.1.1.300/24', 'ipv4')).toContain('格式不正确');
    expect(validatePeWizardInterfaceCidr('2200::100/64', 'ipv4')).toContain('格式不正确');
  });

  it('IPv6: 带掩码合法', () => {
    expect(validatePeWizardInterfaceCidr('2200::100/64', 'ipv6')).toBeUndefined();
    expect(validatePeWizardInterfaceCidr('2408:3333:1002::1/128', 'ipv6')).toBeUndefined();
  });

  it('IPv6: 不带掩码 / 掩码越界 / 含 IPv4 被拦截', () => {
    expect(validatePeWizardInterfaceCidr('2200::100', 'ipv6')).toContain('须带掩码');
    expect(validatePeWizardInterfaceCidr('2200::100/129', 'ipv6')).toContain('格式不正确');
    expect(validatePeWizardInterfaceCidr('20.1.1.100/24', 'ipv6')).toContain('格式不正确');
  });

  it('空值：非必填放行，必填报错', () => {
    expect(validatePeWizardInterfaceCidr('', 'ipv4')).toBeUndefined();
    expect(validatePeWizardInterfaceCidr(undefined, 'ipv6')).toBeUndefined();
    expect(validatePeWizardInterfaceCidr('  ', 'ipv6', { required: true, label: 'WAN 侧 IPv6 地址/掩码' })).toBe(
      '请输入WAN 侧 IPv6 地址/掩码',
    );
  });
});
