import { formatVrConfigPushError } from './vrPushError';

const SCHEMA =
  '/interfaces_GigabitEthernet/0/ipv4_static: does not match the regex pattern ^(?:(?:[0-9])\\.){3}(?:[0-9])\\/(?:[1-9]|[1-2]\\d|[3][0-2])$';

describe('formatVrConfigPushError', () => {
  it('explains a WAN IPv4 missing its mask', () => {
    const text = formatVrConfigPushError(SCHEMA, {
      interfaces_GigabitEthernet: [
        { name: 'GigabitEthernet 0/7/0', ipv4_static: '44.1.1.44' },
        { name: 'GigabitEthernet 0/8/0', ipv4_static: '34.1.1.4/24' },
      ],
    });
    expect(text).toBe(
      '下发失败：接口 GigabitEthernet 0/7/0 的 IPv4「44.1.1.44」没有填写掩码，请改成 44.1.1.44/24 这种格式后再下发。',
    );
    expect(text).not.toContain('regex');
  });

  it('keeps an already readable message', () => {
    expect(formatVrConfigPushError('设备离线')).toBe('下发失败：设备离线');
  });
});
