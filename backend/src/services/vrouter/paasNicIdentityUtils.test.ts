import { normalizePaasNicIdentity, parsePaasNicIdentityJson } from './paasNicIdentityUtils';

describe('paasNicIdentityUtils', () => {
  it('normalizes direct wan/lan payload from device report', () => {
    const res = normalizePaasNicIdentity({
      wan: { name: 'GigabitEthernet0/7/0', ipv4: '10.1.1.100/24', ipv6: '2100::100/64' },
      lan: { name: 'GigabitEthernet0/8/0', ipv4: '12.1.1.1/24', ipv6: '' },
      wan_pci: '0000:00:07.0',
      lan_pci: '0000:00:08.0',
    });
    expect(res).toEqual({
      wan: { name: 'GigabitEthernet0/7/0', ipv4: '10.1.1.100/24', ipv6: '2100::100/64' },
      lan: { name: 'GigabitEthernet0/8/0', ipv4: '12.1.1.1/24', ipv6: '' },
      wan_pci: '0000:00:07.0',
      lan_pci: '0000:00:08.0',
    });
  });

  it('normalizes net_overview from device GET /status and splits mixed IP families', () => {
    const res = normalizePaasNicIdentity({
      wan_pci: '0000:00:07.0',
      lan_pci: '0000:00:08.0',
      net_overview: {
        wan: {
          name: 'GigabitEthernet0/7/0',
          ip: '20.1.1.100/24, fe80::1/64, 2200::100/64',
        },
        lan: { name: 'GigabitEthernet0/8/0', ip: '未初始化身份' },
      },
    });
    expect(res).toEqual({
      wan: { name: 'GigabitEthernet0/7/0', ipv4: '20.1.1.100/24', ipv6: '2200::100/64' },
      lan: { name: 'GigabitEthernet0/8/0', ipv4: '', ipv6: '' },
      wan_pci: '0000:00:07.0',
      lan_pci: '0000:00:08.0',
    });
  });

  it('returns null for empty or invalid payloads', () => {
    expect(normalizePaasNicIdentity(null)).toBeNull();
    expect(normalizePaasNicIdentity({ wan: { name: '-', ip: '-' }, lan: {} })).toBeNull();
    expect(parsePaasNicIdentityJson('{invalid-json')).toBeNull();
    expect(parsePaasNicIdentityJson('')).toBeNull();
  });
});
