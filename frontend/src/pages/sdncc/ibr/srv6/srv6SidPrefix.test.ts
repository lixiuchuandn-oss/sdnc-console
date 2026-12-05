import {
  extractSrv6FunctionBits16,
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
