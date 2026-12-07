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

/** 按 RFC 5952 将 8 段 16-bit 整数格式化为标准小写压缩 IPv6 字符串 */
export function formatIpv6FromHextets(hextets: readonly number[]): string {
  if (hextets.length !== 8) return '';
  const words = hextets.map((h) => h & 0xffff);
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i += 1) {
    if (words[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen += 1;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  const parts = words.map((w) => w.toString(16));
  if (bestLen < 2) {
    return parts.join(':');
  }
  const left = parts.slice(0, bestStart).join(':');
  const right = parts.slice(bestStart + bestLen).join(':');
  return `${left}::${right}`;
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

/**
 * 基于已校验的 SRv6 SID 前缀推导设备动态分配的实际 Locator SID（默认单 VRF 首个 `functionIndex = 1`）。
 * 将 `[effectivePlen, effectivePlen + 16)` 位写入 `functionIndex`，其余位保持不变。
 */
export function deriveSrv6DynamicSidFromPrefix(sidPrefix: unknown, functionIndex = 1): string {
  if (!Number.isInteger(functionIndex) || functionIndex < 0 || functionIndex > 0xffff) {
    return '';
  }
  const r = validateSrv6SidPrefixPhase1(sidPrefix);
  if (!r.ok || !r.host) return '';
  const hextets = parseIpv6ToHextets(r.host);
  if (!hextets) return '';

  const effectivePlen = r.plen ?? SRV6_SID_DEFAULT_PLEN;
  const next = [...hextets];
  for (let i = 0; i < SRV6_SID_FUNCTION_BITS; i += 1) {
    const bitPos = effectivePlen + i;
    const wordIdx = bitPos >> 4;
    const bitInWord = 15 - (bitPos & 15);
    const bit = (functionIndex >> (SRV6_SID_FUNCTION_BITS - 1 - i)) & 1;
    if (bit) {
      next[wordIdx] |= 1 << bitInWord;
    } else {
      next[wordIdx] &= ~(1 << bitInWord);
    }
  }
  return formatIpv6FromHextets(next);
}

const normTrim = (v: unknown): string => String(v ?? '').trim();

/** 判断是否正在修改设备已有的 SRv6 Locator 名称或 SID 前缀（首次新增无存量时返回 false） */
export function hasSrv6LocatorOrPrefixChanged(
  prev: { locator?: unknown; prefix?: unknown } | null | undefined,
  next: { locator?: unknown; prefix?: unknown },
): boolean {
  const prevLoc = normTrim(prev?.locator);
  const prevPrefix = normTrim(prev?.prefix);
  if (!prevLoc && !prevPrefix) return false;
  return prevLoc !== normTrim(next.locator) || prevPrefix !== normTrim(next.prefix);
}

export function srv6SidPrefixPhase1Extra(): string {
  return `一阶段：无掩码（默认 /${SRV6_SID_DEFAULT_PLEN}）或 /${SRV6_SID_PREFIX_PLEN_MIN}–/${SRV6_SID_PREFIX_PLEN_MAX}，紧跟前缀后的 ${SRV6_SID_FUNCTION_BITS} bit function 字段须全为 0；自定义 block-len/node-len/func-bits 暂不开放`;
}
