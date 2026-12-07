import {
  deriveSrv6DynamicSidFromPrefix,
  extractSrv6FunctionBits16,
  formatIpv6FromHextets,
  hasSrv6LocatorOrPrefixChanged,
  parseIpv6ToHextets,
  SRV6_SID_PREFIX_PLEN_MAX,
  SRV6_SID_PREFIX_PLEN_MIN,
  validateSrv6SidPrefixPhase1,
} from './srv6SidPrefix';

describe('parseIpv6ToHextets & extractSrv6FunctionBits16', () => {
  it('expands compressed IPv6 and rejects invalid syntax', () => {
    expect(parseIpv6ToHextets('2100:0:0:0:1::100')).toEqual([0x2100, 0, 0, 0, 1, 0, 0, 0x100]);
    expect(parseIpv6ToHextets('2100::100')).toEqual([0x2100, 0, 0, 0, 0, 0, 0, 0x100]);
    expect(parseIpv6ToHextets('2100::::1')).toBeNull();
    expect(parseIpv6ToHextets('2001:db8:1')).toBeNull();
    expect(parseIpv6ToHextets('2400:12345::1')).toBeNull();
  });

  it('extracts unaligned 16-bit function slices cleanly', () => {
    const h40 = parseIpv6ToHextets('2400:0:0001::')!;
    expect(extractSrv6FunctionBits16(h40, 40)).toBe(0x0100);
    const h40ok = parseIpv6ToHextets('2400:0:ff00::')!;
    expect(extractSrv6FunctionBits16(h40ok, 40)).toBe(0);
  });
});

describe('validateSrv6SidPrefixPhase1', () => {
  it('accepts empty and bare IPv6 with zeroed bits [64, 80)', () => {
    expect(validateSrv6SidPrefixPhase1('').ok).toBe(true);
    expect(validateSrv6SidPrefixPhase1('2400:1234::1')).toEqual({
      ok: true,
      host: '2400:1234::1',
    });
    expect(validateSrv6SidPrefixPhase1('2100::100')).toEqual({
      ok: true,
      host: '2100::100',
    });
    expect(validateSrv6SidPrefixPhase1('2100:0:0:0:0::100').ok).toBe(true);
  });

  it('accepts plen in [40,88] when 16-bit function slice is zero', () => {
    expect(validateSrv6SidPrefixPhase1('2400::/40')).toEqual({
      ok: true,
      host: '2400::',
      plen: 40,
    });
    expect(validateSrv6SidPrefixPhase1('2400:1234::100/64')).toEqual({
      ok: true,
      host: '2400:1234::100',
      plen: 64,
    });
    expect(validateSrv6SidPrefixPhase1('2100:0:1::100/48').ok).toBe(true);
    expect(validateSrv6SidPrefixPhase1('2400:0:ff00::/40').ok).toBe(true);
    expect(validateSrv6SidPrefixPhase1('2400:0:0:0:0:ff00::1/88').ok).toBe(true);
    expect(validateSrv6SidPrefixPhase1('2400::/88')).toEqual({
      ok: true,
      host: '2400::',
      plen: 88,
    });
  });

  it('rejects non-zero 16-bit function field after plen (including default /64)', () => {
    expect(validateSrv6SidPrefixPhase1('2100:0:0:0:1::100')).toEqual({
      ok: false,
      message: expect.stringContaining('64–79'),
    });
    expect(validateSrv6SidPrefixPhase1('2100:0:0:0:1::100')).toEqual({
      ok: false,
      message: expect.stringContaining('0x0001'),
    });

    expect(validateSrv6SidPrefixPhase1('2100:0:0:0:1::100/64').ok).toBe(false);
    expect(validateSrv6SidPrefixPhase1('2100:0:0:1::/48').ok).toBe(false);

    expect(validateSrv6SidPrefixPhase1('2400:0:0001::/40')).toEqual({
      ok: false,
      message: expect.stringContaining('0x0100'),
    });

    expect(validateSrv6SidPrefixPhase1('2400:0:0:0:0:0001::/88')).toEqual({
      ok: false,
      message: expect.stringContaining('0x0100'),
    });
  });

  it('rejects malformed IPv6 syntax', () => {
    expect(validateSrv6SidPrefixPhase1('2100::::1').ok).toBe(false);
    expect(validateSrv6SidPrefixPhase1('2001:db8:1').ok).toBe(false);
    expect(validateSrv6SidPrefixPhase1('2400:12345::1').ok).toBe(false);
  });

  it('rejects plen outside phase-1 range', () => {
    expect(validateSrv6SidPrefixPhase1('2400::/32')).toEqual({
      ok: false,
      message: expect.stringContaining(String(SRV6_SID_PREFIX_PLEN_MIN)),
    });
    expect(validateSrv6SidPrefixPhase1('2400::/32')).toEqual({
      ok: false,
      message: expect.stringContaining(String(SRV6_SID_PREFIX_PLEN_MAX)),
    });
    expect(validateSrv6SidPrefixPhase1('2400::/96').ok).toBe(false);
  });

  it('rejects spaces / advanced CLI tokens', () => {
    const r = validateSrv6SidPrefixPhase1('2400::/64 block-len 32');
    expect(r.ok).toBe(false);
  });
});

describe('formatIpv6FromHextets & deriveSrv6DynamicSidFromPrefix', () => {
  it('formats 8-word IPv6 according to RFC 5952 compression rules', () => {
    expect(formatIpv6FromHextets([0x2100, 0, 0, 0, 1, 0, 0, 0x100])).toBe('2100::1:0:0:100');
    expect(formatIpv6FromHextets([0x240e, 0x398, 0x8507, 1, 1, 0, 0, 0x301])).toBe(
      '240e:398:8507:1:1::301',
    );
    expect(formatIpv6FromHextets([0x2400, 0x1234, 0x5678, 1, 0, 0, 0, 0])).toBe(
      '2400:1234:5678:1::',
    );
    expect(formatIpv6FromHextets([0, 0, 0, 0, 0, 0, 0, 1])).toBe('::1');
    expect(formatIpv6FromHextets([0x2001, 0xdb8, 0, 1, 1, 1, 1, 1])).toBe('2001:db8:0:1:1:1:1:1');
  });

  it('derives dynamic SID with function=1 by default for single-VRF ND proxy', () => {
    expect(deriveSrv6DynamicSidFromPrefix('2100::100')).toBe('2100::1:0:0:100');
    expect(deriveSrv6DynamicSidFromPrefix('2100::100/64')).toBe('2100::1:0:0:100');
    expect(deriveSrv6DynamicSidFromPrefix('240e:398:8507:1::301')).toBe('240e:398:8507:1:1::301');
    expect(deriveSrv6DynamicSidFromPrefix('240e:398:8507:1::301/64')).toBe(
      '240e:398:8507:1:1::301',
    );
    expect(deriveSrv6DynamicSidFromPrefix('2400:1234:5678::/48')).toBe('2400:1234:5678:1::');
    expect(deriveSrv6DynamicSidFromPrefix('2400:1234:5600::/40')).toBe('2400:1234:5600:100::');
    expect(deriveSrv6DynamicSidFromPrefix('2100::100', 2)).toBe('2100::2:0:0:100');
  });

  it('returns empty string for empty, invalid, or non-zero-function prefixes', () => {
    expect(deriveSrv6DynamicSidFromPrefix('')).toBe('');
    expect(deriveSrv6DynamicSidFromPrefix('not-an-ip')).toBe('');
    expect(deriveSrv6DynamicSidFromPrefix('2100:0:0:0:1::100')).toBe('');
    expect(deriveSrv6DynamicSidFromPrefix('2100::100', -1)).toBe('');
    expect(deriveSrv6DynamicSidFromPrefix('2100::100', 0x10000)).toBe('');
  });
});

describe('hasSrv6LocatorOrPrefixChanged', () => {
  it('returns false when no prior locator or prefix exists', () => {
    expect(hasSrv6LocatorOrPrefixChanged(null, { locator: 'pe1', prefix: '2100::100' })).toBe(false);
    expect(hasSrv6LocatorOrPrefixChanged({}, { locator: 'pe1', prefix: '2100::100' })).toBe(false);
  });

  it('returns false when both locator and prefix remain unchanged', () => {
    expect(
      hasSrv6LocatorOrPrefixChanged(
        { locator: 'pe1', prefix: '2100::100' },
        { locator: ' pe1 ', prefix: '2100::100' },
      ),
    ).toBe(false);
  });

  it('returns true when either locator name or SID prefix changes', () => {
    expect(
      hasSrv6LocatorOrPrefixChanged(
        { locator: 'pe1', prefix: '2100:0:0:0:1::100' },
        { locator: 'pe1', prefix: '2100::100' },
      ),
    ).toBe(true);
    expect(
      hasSrv6LocatorOrPrefixChanged(
        { locator: 'pe1', prefix: '2100::100' },
        { locator: 'pe1-v2', prefix: '2100::100' },
      ),
    ).toBe(true);
  });
});
