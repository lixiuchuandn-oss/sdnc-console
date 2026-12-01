import {
  lanRowEligibleForAsnBackfill,
  parseWizardAsn,
  routerIdFromIpv4,
  suggestedLanBgpAsn,
} from './vrWizardFormUtils';

describe('routerIdFromIpv4', () => {
  it('uses the IPv4 host address without its CIDR prefix', () => {
    expect(routerIdFromIpv4('11.1.1.11/24')).toBe('11.1.1.11');
  });

  it('leaves an empty address unset', () => {
    expect(routerIdFromIpv4('')).toBeUndefined();
    expect(routerIdFromIpv4(undefined)).toBeUndefined();
  });
});

describe('suggestedLanBgpAsn', () => {
  it('fills empty LAN ASN from public ASN', () => {
    expect(suggestedLanBgpAsn(65002, undefined, undefined)).toBe(65002);
    expect(suggestedLanBgpAsn(65002, '', undefined)).toBe(65002);
    expect(parseWizardAsn('')).toBeUndefined();
  });

  it('follows public ASN when LAN still matches the previous public value', () => {
    expect(suggestedLanBgpAsn(65003, 65002, 65002)).toBe(65003);
  });

  it('does not overwrite a LAN ASN the user changed', () => {
    expect(suggestedLanBgpAsn(65003, 65008, 65002)).toBe(65008);
  });

  it('leaves LAN ASN unchanged when public ASN is cleared', () => {
    expect(suggestedLanBgpAsn(undefined, 65002, 65002)).toBe(65002);
  });

  it('skips empty placeholder LAN rows', () => {
    expect(lanRowEligibleForAsnBackfill({})).toBe(false);
    expect(lanRowEligibleForAsnBackfill({ vrf: 10002 })).toBe(true);
    expect(lanRowEligibleForAsnBackfill({ ifName: 'GigabitEthernet 0/b/0' })).toBe(true);
    expect(lanRowEligibleForAsnBackfill({ asn: 65002 })).toBe(true);
  });
});
