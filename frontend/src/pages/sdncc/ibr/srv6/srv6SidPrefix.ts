/**
 * SRv6 SID / Locator 前缀（一阶段）：
 * - 无掩码：设备侧默认 /64
 * - 带掩码：仅允许 plen ∈ [40, 88]（设备可省略 block-len/node-len，走 FRR 默认 node-len=24）
 * 特殊拆分（block/node/func、plen∉[40,88]）二阶段再开。
 */

export const SRV6_SID_PREFIX_PLEN_MIN = 40;
export const SRV6_SID_PREFIX_PLEN_MAX = 88;
export const SRV6_SID_DEFAULT_PLEN = 64;
export const SRV6_SID_FUNCTION_BITS = 16;

const IPV6_HEX_GROUP_RE = /^[0-9a-fA-F]{1,4}$/;
const IPV6_CIDR_RE = /^([^/\s]+)\/([0-9]|[1-9]\d|1[01]\d|12[0-8])$/;

/** 解析标准 IPv6 地址（不含掩码/zone）为 8 段 16-bit 整数；非法返回 null */
export function parseIpv6ToHextets(raw: string): number[] | null {
  const s = String(raw ?? '').trim();
  if (!s || /\s/.test(s) || s.includes(':::')) return null;

  const dblIdx = s.indexOf('::');
  if (dblIdx !== -1) {
    if (s.indexOf('::', dblIdx + 2) !== -1) return null;
    const leftRaw = s.slice(0, dblIdx);
    const rightRaw = s.slice(dblIdx + 2);
    const left = leftRaw ? leftRaw.split(':') : [];
    const right = rightRaw ? rightRaw.split(':') : [];
    const total = left.length + right.length;
    if (total >= 8) return null;
    if (!left.every((g) => IPV6_HEX_GROUP_RE.test(g)) || !right.every((g) => IPV6_HEX_GROUP_RE.test(g))) {
      return null;
    }
    const zeros = new Array<number>(8 - total).fill(0);
    return [
      ...left.map((g) => Number.parseInt(g, 16)),
      ...zeros,
      ...right.map((g) => Number.parseInt(g, 16)),
    ];
  }

  const groups = s.split(':');
  if (groups.length !== 8 || !groups.every((g) => IPV6_HEX_GROUP_RE.test(g))) {
    return null;
  }
  return groups.map((g) => Number.parseInt(g, 16));
}

/** 提取从 MSB 第 effectivePlen 位起连续 16 bit 的 SRv6 function 字段值 */
export function extractSrv6FunctionBits16(hextets: readonly number[], effectivePlen: number): number {
  let value = 0;
  for (let i = 0; i < SRV6_SID_FUNCTION_BITS; i += 1) {
    const bitPos = effectivePlen + i;
    const wordIdx = bitPos >> 4;
    const bitInWord = 15 - (bitPos & 15);
    const bit = ((hextets[wordIdx] ?? 0) >> bitInWord) & 1;
    value = (value << 1) | bit;
  }
  return value;
}

export type Srv6SidPrefixPhase1Ok = {
  ok: true;
  host: string;
  /** 无掩码时为 undefined（设备默认 64） */
  plen?: number;
};

export type Srv6SidPrefixPhase1Err = {
  ok: false;
  message: string;
};

export type Srv6SidPrefixPhase1Result = Srv6SidPrefixPhase1Ok | Srv6SidPrefixPhase1Err;

/** 空串视为未填（由表单 required / 业务层决定是否必填） */
export function validateSrv6SidPrefixPhase1(raw: unknown): Srv6SidPrefixPhase1Result {
  const s = String(raw ?? '').trim();
  if (!s) {
    return { ok: true, host: '' };
  }
  if (/\s/.test(s)) {
    return { ok: false, message: 'SID 前缀请勿包含空格或附加参数（block-len 等暂不支持）' };
  }

  let host = s;
  let plen: number | undefined;

  if (s.includes('/')) {
    const cidr = s.match(IPV6_CIDR_RE);
    if (!cidr) {
      return {
        ok: false,
        message: `格式示例：2400:1234::1（无掩码，设备默认 /${SRV6_SID_DEFAULT_PLEN}）或 2400:1234::/64（掩码 ${SRV6_SID_PREFIX_PLEN_MIN}–${SRV6_SID_PREFIX_PLEN_MAX}）`,
      };
    }
    host = cidr[1];
    plen = Number(cidr[2]);
    if (plen < SRV6_SID_PREFIX_PLEN_MIN || plen > SRV6_SID_PREFIX_PLEN_MAX) {
      return {
        ok: false,
        message: `带掩码时前缀长度须为 ${SRV6_SID_PREFIX_PLEN_MIN}–${SRV6_SID_PREFIX_PLEN_MAX}（当前 ${plen}）；其它长度需 block-len/node-len，一阶段暂不支持`,
      };
    }
  }

  const hextets = parseIpv6ToHextets(host);
  if (!hextets) {
    return {
      ok: false,
      message: '请填写合法的 IPv6 地址（示例：2400:1234::1 或 2400:1234::/64）',
    };
  }

  const effectivePlen = plen ?? SRV6_SID_DEFAULT_PLEN;
  const funcBits = extractSrv6FunctionBits16(hextets, effectivePlen);
  if (funcBits !== 0) {
    return {
      ok: false,
      message: `SID 前缀第 ${effectivePlen}–${effectivePlen + SRV6_SID_FUNCTION_BITS - 1} 位（16 bit function 字段）必须全为 0，当前为 0x${funcBits.toString(16).padStart(4, '0')}（例如 2100:0:0:0:1::100 应改为 2100::100）`,
    };
  }

  return plen !== undefined ? { ok: true, host, plen } : { ok: true, host };
}

export function srv6SidPrefixPhase1Extra(): string {
  return `一阶段：无掩码（默认 /${SRV6_SID_DEFAULT_PLEN}）或 /${SRV6_SID_PREFIX_PLEN_MIN}–/${SRV6_SID_PREFIX_PLEN_MAX}，紧跟前缀后的 ${SRV6_SID_FUNCTION_BITS} bit function 字段须全为 0；自定义 block-len/node-len/func-bits 暂不开放`;
}
