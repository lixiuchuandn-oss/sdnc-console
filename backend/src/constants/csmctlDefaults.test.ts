import { SDNC_DEFAULT_CSMCTL_ADDRESS } from './csmctlDefaults';

const mockGetSystemSetting = jest.fn((_key: string) => '');

jest.mock('../config/systemSettings', () => ({
  getSystemSetting: (key: string) => mockGetSystemSetting(key),
}));

describe('csmctlDefaults', () => {
  it('SDNC default points to local compose port', () => {
    expect(SDNC_DEFAULT_CSMCTL_ADDRESS).toBe('https://127.0.0.1:8016');
  });
});

describe('resolveCsmctlAddress', () => {
  const prevFlavor = process.env.PRODUCT_FLAVOR;
  const prevEnv = process.env.CSMCTL_ADDRESS;

  afterEach(() => {
    if (prevFlavor === undefined) delete process.env.PRODUCT_FLAVOR;
    else process.env.PRODUCT_FLAVOR = prevFlavor;
    if (prevEnv === undefined) delete process.env.CSMCTL_ADDRESS;
    else process.env.CSMCTL_ADDRESS = prevEnv;
    jest.resetModules();
    mockGetSystemSetting.mockReset();
  });

  it('falls back to SDNC default when env unset', () => {
    process.env.PRODUCT_FLAVOR = 'sdnc';
    delete process.env.CSMCTL_ADDRESS;
    jest.resetModules();
    const { resolveCsmctlAddress } = require('../services/vrouter/csmctlEndpoint');
    expect(resolveCsmctlAddress()).toEqual({ address: 'https://127.0.0.1:8016', source: 'default' });
  });

  it('uses CSMCTL_ADDRESS env', () => {
    process.env.PRODUCT_FLAVOR = 'sdnc';
    process.env.CSMCTL_ADDRESS = 'https://sdnc-csmctl:8016';
    jest.resetModules();
    const { resolveCsmctlAddress } = require('../services/vrouter/csmctlEndpoint');
    expect(resolveCsmctlAddress()).toEqual({ address: 'https://sdnc-csmctl:8016', source: 'env' });
  });

  it('ignores legacy CSMCTL_ADDRESS in system settings', () => {
    process.env.PRODUCT_FLAVOR = 'sdnc';
    process.env.CSMCTL_ADDRESS = 'https://sdnc-csmctl:8016';
    mockGetSystemSetting.mockImplementation((key: string) =>
      key === 'CSMCTL_ADDRESS' ? 'https://10.20.255.93:8016' : '',
    );
    jest.resetModules();
    const { resolveCsmctlAddressRaw } = require('../services/vrouter/csmctlEndpoint');
    expect(resolveCsmctlAddressRaw()).toBe('https://sdnc-csmctl:8016');
  });

  it('returns empty for tower without env', () => {
    process.env.PRODUCT_FLAVOR = 'tower';
    delete process.env.CSMCTL_ADDRESS;
    jest.resetModules();
    const { resolveCsmctlAddress } = require('../services/vrouter/csmctlEndpoint');
    expect(resolveCsmctlAddress()).toEqual({ address: '', source: 'none' });
  });
});
