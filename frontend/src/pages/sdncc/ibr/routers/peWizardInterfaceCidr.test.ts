import {
  peWizardCidrRule,
  peWizardHostIpRule,
  peWizardRouteCidrRule,
  validatePeWizardHostIp,
  validatePeWizardInterfaceCidr,
  validatePeWizardRouteCidr,
} from './peWizardWanRoutes';

describe('validatePeWizardInterfaceCidr', () => {
  it('IPv4: 合法单播接口地址与 /31、/32 放行', () => {
    expect(validatePeWizardInterfaceCidr('20.1.1.100/24', 'ipv4')).toBeUndefined();
    expect(validatePeWizardInterfaceCidr('50.1.1.1/24', 'ipv4')).toBeUndefined();
    expect(validatePeWizardInterfaceCidr('10.0.0.0/31', 'ipv4')).toBeUndefined();
    expect(validatePeWizardInterfaceCidr('10.0.0.1/31', 'ipv4')).toBeUndefined();
    expect(validatePeWizardInterfaceCidr(' 20.1.1.100/32 ', 'ipv4')).toBeUndefined();
  });

  it('IPv4: 拦截网络地址、广播地址、/0 与特殊保留地址', () => {
    expect(validatePeWizardInterfaceCidr('50.1.1.0/24', 'ipv4')).toContain('网络地址');
    expect(validatePeWizardInterfaceCidr('50.1.1.255/24', 'ipv4')).toContain('广播地址');
    expect(validatePeWizardInterfaceCidr('10.0.0.0/8', 'ipv4')).toContain('网络地址');
    expect(validatePeWizardInterfaceCidr('10.255.255.255/8', 'ipv4')).toContain('广播地址');
    expect(validatePeWizardInterfaceCidr('50.1.1.1/0', 'ipv4')).toContain('不能为 /0');
    expect(validatePeWizardInterfaceCidr('0.1.1.1/24', 'ipv4')).toContain('0.0.0.0/8');
    expect(validatePeWizardInterfaceCidr('127.0.0.1/8', 'ipv4')).toContain('环回地址');
    expect(validatePeWizardInterfaceCidr('224.0.0.1/24', 'ipv4')).toContain('组播或保留地址');
    expect(validatePeWizardInterfaceCidr('255.255.255.255/32', 'ipv4')).toContain('组播或保留地址');
  });

  it('IPv4: 不带掩码 / 掩码越界 / 非法地址被拦截', () => {
    expect(validatePeWizardInterfaceCidr('20.1.1.100', 'ipv4')).toContain('须带掩码');
    expect(validatePeWizardInterfaceCidr('20.1.1.100/33', 'ipv4')).toContain('格式不正确');
    expect(validatePeWizardInterfaceCidr('20.1.1.300/24', 'ipv4')).toContain('格式不正确');
    expect(validatePeWizardInterfaceCidr('2200::100/64', 'ipv4')).toContain('格式不正确');
  });

  it('IPv6: 合法单播接口地址与 /127、/128 放行', () => {
    expect(validatePeWizardInterfaceCidr('2200::100/64', 'ipv6')).toBeUndefined();
    expect(validatePeWizardInterfaceCidr('2500::/127', 'ipv6')).toBeUndefined();
    expect(validatePeWizardInterfaceCidr('2500::1/127', 'ipv6')).toBeUndefined();
    expect(validatePeWizardInterfaceCidr('2408:3333:1002::1/128', 'ipv6')).toBeUndefined();
  });

  it('IPv6: 拦截全零主机位、语法畸形、/0 与特殊地址段', () => {
    expect(validatePeWizardInterfaceCidr('2500::/64', 'ipv6')).toContain('主机位全为 0');
    expect(validatePeWizardInterfaceCidr('2500:::100/64', 'ipv6')).toContain('格式不正确');
    expect(validatePeWizardInterfaceCidr('2500::1::2/64', 'ipv6')).toContain('格式不正确');
    expect(validatePeWizardInterfaceCidr('12345::1/64', 'ipv6')).toContain('格式不正确');
    expect(validatePeWizardInterfaceCidr('2500::1/0', 'ipv6')).toContain('不能为 /0');
    expect(validatePeWizardInterfaceCidr('::/64', 'ipv6')).toContain('未指定地址');
    expect(validatePeWizardInterfaceCidr('::1/128', 'ipv6')).toContain('环回地址');
    expect(validatePeWizardInterfaceCidr('fe80::1/64', 'ipv6')).toContain('链路本地地址');
    expect(validatePeWizardInterfaceCidr('ff02::1/64', 'ipv6')).toContain('组播地址');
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

describe('validatePeWizardRouteCidr', () => {
  it('IPv4 路由目的网段允许默认路由与网络前缀，拦截错误格式', () => {
    expect(validatePeWizardRouteCidr('0.0.0.0/0', 'ipv4')).toBeUndefined();
    expect(validatePeWizardRouteCidr('60.1.1.0/24', 'ipv4')).toBeUndefined();
    expect(validatePeWizardRouteCidr('20.2.2.100/32', 'ipv4')).toBeUndefined();
    expect(validatePeWizardRouteCidr('60.1.1.0', 'ipv4')).toContain('须带掩码');
    expect(validatePeWizardRouteCidr('60.1.1.300/24', 'ipv4')).toContain('格式不正确');
    expect(validatePeWizardRouteCidr('60.1.1.0/33', 'ipv4')).toContain('格式不正确');
  });

  it('IPv6 路由目的网段允许 ::/0 与网络前缀，拦截错误格式', () => {
    expect(validatePeWizardRouteCidr('::/0', 'ipv6')).toBeUndefined();
    expect(validatePeWizardRouteCidr('2600::/64', 'ipv6')).toBeUndefined();
    expect(validatePeWizardRouteCidr('2408:3333:1002::/64', 'ipv6')).toBeUndefined();
    expect(validatePeWizardRouteCidr('2600:::1/64', 'ipv6')).toContain('格式不正确');
    expect(validatePeWizardRouteCidr('2600::', 'ipv6')).toContain('须带掩码');
    expect(validatePeWizardRouteCidr('2600::/129', 'ipv6')).toContain('格式不正确');
  });
});

describe('validatePeWizardHostIp', () => {
  it('Router-ID 校验', () => {
    expect(validatePeWizardHostIp('50.1.1.100', 'ipv4', { required: true, kind: 'routerId' })).toBeUndefined();
    expect(validatePeWizardHostIp('1.1.1.1', 'ipv4', { required: true, kind: 'routerId' })).toBeUndefined();
    expect(validatePeWizardHostIp('0.0.0.0', 'ipv4', { kind: 'routerId' })).toContain('0.0.0.0');
    expect(validatePeWizardHostIp('255.255.255.255', 'ipv4', { kind: 'routerId' })).toContain('255.255.255.255');
    expect(validatePeWizardHostIp('50.1.1.100/24', 'ipv4', { kind: 'routerId' })).toContain('不应包含掩码');
    expect(validatePeWizardHostIp('999.1.1.1', 'ipv4', { kind: 'routerId' })).toContain('格式不正确');
  });

  it('IPv4 网关校验', () => {
    expect(validatePeWizardHostIp('1.2.3.1', 'ipv4')).toBeUndefined();
    expect(validatePeWizardHostIp('0.0.0.0', 'ipv4')).toContain('单播');
    expect(validatePeWizardHostIp('127.0.0.1', 'ipv4')).toContain('单播');
    expect(validatePeWizardHostIp('224.0.0.1', 'ipv4')).toContain('单播');
    expect(validatePeWizardHostIp('1.2.3.1/24', 'ipv4')).toContain('不应包含掩码');
  });

  it('IPv6 网关校验', () => {
    expect(validatePeWizardHostIp('2500::1', 'ipv6')).toBeUndefined();
    expect(validatePeWizardHostIp('fe80::1', 'ipv6')).toBeUndefined();
    expect(validatePeWizardHostIp('::', 'ipv6')).toContain('未指定地址');
    expect(validatePeWizardHostIp('::1', 'ipv6')).toContain('环回地址');
    expect(validatePeWizardHostIp('ff02::1', 'ipv6')).toContain('组播地址');
    expect(validatePeWizardHostIp('2500:::1', 'ipv6')).toContain('格式不正确');
    expect(validatePeWizardHostIp('2500::1/64', 'ipv6')).toContain('不应包含掩码');
  });
});

describe('antd rule required flag', () => {
  it('required 选项控制 rule.required 属性（用于渲染表单必填星号）', () => {
    expect(peWizardCidrRule('ipv4', { required: true })).toHaveProperty('required', true);
    expect(peWizardCidrRule('ipv4')).not.toHaveProperty('required');
    expect(peWizardRouteCidrRule('ipv6', { required: true })).toHaveProperty('required', true);
    expect(peWizardRouteCidrRule('ipv6')).not.toHaveProperty('required');
    expect(peWizardHostIpRule('ipv4', { required: true, kind: 'routerId' })).toHaveProperty('required', true);
    expect(peWizardHostIpRule('ipv4')).not.toHaveProperty('required');
  });
});
