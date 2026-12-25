import { isLinkLocalIpv6Host, sanitizeIpv6RouteItemForDevice } from './ipv6LinkLocal';

describe('ipv6LinkLocal', () => {
  it('recognizes fe80::/10 link-local IPv6 hosts case-insensitively and rejects others', () => {
    expect(isLinkLocalIpv6Host('fe80::1')).toBe(true);
    expect(isLinkLocalIpv6Host('FE80::F816:3EFF:FE1A:A71E')).toBe(true);
    expect(isLinkLocalIpv6Host('fe80:0:0:0:f816:3eff:fe1a:a71e')).toBe(true);
    expect(isLinkLocalIpv6Host('febf::1')).toBe(true);
    expect(isLinkLocalIpv6Host('fec0::1')).toBe(false);
    expect(isLinkLocalIpv6Host('203::33')).toBe(false);
    expect(isLinkLocalIpv6Host('2408:3333::1')).toBe(false);
    expect(isLinkLocalIpv6Host('fe80::1/64')).toBe(false);
    expect(isLinkLocalIpv6Host('nexthop-vrf 0')).toBe(false);
    expect(isLinkLocalIpv6Host('')).toBe(false);
    expect(isLinkLocalIpv6Host(undefined)).toBe(false);
  });

  it('sanitizeIpv6RouteItemForDevice preserves trimmed dev only for link-local via', () => {
    expect(
      sanitizeIpv6RouteItemForDevice({
        destination: '::/0',
        via: 'fe80::1',
        dev: ' GigabitEthernet 0/3/0 ',
      }),
    ).toEqual({
      destination: '::/0',
      via: 'fe80::1',
      dev: 'GigabitEthernet 0/3/0',
    });

    expect(
      sanitizeIpv6RouteItemForDevice({
        destination: '::/0',
        via: '203::33',
        dev: 'GigabitEthernet 0/3/0',
      }),
    ).toEqual({
      destination: '::/0',
      via: '203::33',
    });

    expect(
      sanitizeIpv6RouteItemForDevice({
        destination: '::/0',
        vrf: 4001,
        via: 'nexthop-vrf 0',
        dev: 'GigabitEthernet 0/3/0',
      }),
    ).toEqual({
      destination: '::/0',
      vrf: 4001,
      via: 'nexthop-vrf 0',
    });

    expect(
      sanitizeIpv6RouteItemForDevice({
        destination: '::/0',
        via: 'fe80::1',
        dev: '   ',
      }),
    ).toEqual({
      destination: '::/0',
      via: 'fe80::1',
    });
  });
});
