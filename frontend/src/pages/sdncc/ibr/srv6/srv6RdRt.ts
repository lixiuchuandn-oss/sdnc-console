/**
 * SRv6 RD/RT 档案辅助（隧道侧从 PE 配置回读；REUSE_VRF 对齐见 backend srv6.reuseRdRt.ts）。
 */

export type Srv6RdRtMeta = {
  rtCommon: string;
  rdMap: Record<string, string>;
};

/** Type-0 RD/RT：`数字:数字`（不强制 200: 前缀，便于网工手工指定） */
const RD_RT_TOKEN_RE = /^\d+:\d+$/;

export const isValidRdRtToken = (value: unknown): boolean =>
  RD_RT_TOKEN_RE.test(String(value ?? '').trim());

export const validateSrv6RdRtMeta = (meta: Srv6RdRtMeta | null | undefined): string | null => {
  const rt = String(meta?.rtCommon ?? '').trim();
  const peA = String(meta?.rdMap?.peA ?? '').trim();
  const peB = String(meta?.rdMap?.peB ?? '').trim();
  if (!rt || !peA || !peB) {
    return '请填写公共 RT 与 PE-A / PE-B 的 RD';
  }
  if (![rt, peA, peB].every(isValidRdRtToken)) {
    return 'RD/RT 须为「数字:数字」格式（例如 200:100 或 65001:1）';
  }
  if (peA === peB) {
    return 'PE-A 与 PE-B 的 RD 不能相同';
  }
  return null;
};

/** 从 PE 配置指定 VRF 的 BGP ipv4 unicast AF 读取 RD/RT（PE 角色向导落点） */
export const extractRdRtFromPeConfigForVrf = (
  cfg: unknown,
  vrf: unknown,
): { rd?: string; rt?: string } => {
  if (vrf == null || vrf === '' || !cfg || typeof cfg !== 'object') return {};
  const bgpArr = Array.isArray((cfg as { bgp?: unknown }).bgp)
    ? ((cfg as { bgp: unknown[] }).bgp as Record<string, unknown>[])
    : [];
  const hit = bgpArr.find((b) => b && String(b.vrf) === String(vrf));
  if (!hit) return {};
  const afs = Array.isArray(hit.address_family) ? (hit.address_family as Record<string, unknown>[]) : [];
  const af =
    afs.find(
      (a) =>
        String(a?.address_family || '').toLowerCase() === 'ipv4' &&
        String(a?.modifiler || a?.modifier || '').toLowerCase() === 'unicast',
    ) || afs[0];
  const rd = String(af?.route_distinguisher ?? '').trim();
  const rt = String(af?.route_target ?? '').trim();
  return {
    ...(rd ? { rd } : {}),
    ...(rt ? { rt } : {}),
  };
};

/**
 * 由两端 PE 已选内网 VRF 组装隧道 rdRtMeta。
 * 两端 RT 须一致；不一致或任一侧缺失时返回 null。
 */
export const buildSrv6RdRtMetaFromPeEndpoints = (args: {
  peACfg?: unknown;
  peBCfg?: unknown;
  peAVrf?: unknown;
  peBVrf?: unknown;
}): Srv6RdRtMeta | null => {
  const a = extractRdRtFromPeConfigForVrf(args.peACfg, args.peAVrf);
  const b = extractRdRtFromPeConfigForVrf(args.peBCfg, args.peBVrf);
  if (!a.rd || !b.rd || !a.rt || !b.rt) return null;
  if (a.rt !== b.rt) return null;
  return {
    rtCommon: a.rt,
    rdMap: { peA: a.rd, peB: b.rd },
  };
};

export type Srv6RdRtIssue = {
  code: 'missing' | 'rt_mismatch' | 'same_rd' | 'invalid_format';
  title: string;
  description: string;
  toastMessage: string;
};

const formatEndpointMissingHint = (label: string, rd?: string, rt?: string): string | null => {
  const missing: string[] = [];
  if (!rd) missing.push('RD');
  if (!rt) missing.push('RT');
  return missing.length > 0 ? `${label} 缺少 ${missing.join('/')}` : null;
};

/** 结合两端 PE 配置与回退档案给出精确的 RD/RT 校验诊断与提示语 */
export const diagnoseSrv6RdRtEndpoints = (args: {
  peACfg?: unknown;
  peBCfg?: unknown;
  peAVrf?: unknown;
  peBVrf?: unknown;
  fallbackMeta?: Srv6RdRtMeta | null;
}): { meta: Srv6RdRtMeta | null; issue: Srv6RdRtIssue | null } => {
  const a = extractRdRtFromPeConfigForVrf(args.peACfg, args.peAVrf);
  const b = extractRdRtFromPeConfigForVrf(args.peBCfg, args.peBVrf);

  if (a.rt && b.rt && a.rt !== b.rt) {
    return {
      meta: null,
      issue: {
        code: 'rt_mismatch',
        title: '两端 PE 的路由目标（RT）不一致',
        description: `PE-A 当前 RT 为 ${a.rt}，PE-B 当前 RT 为 ${b.rt}。请前往 PE 角色向导第 2 步「LAN 侧配置 → BGP 配置（LAN）」将两端 RT 调整为一致后，再返回本向导。`,
        toastMessage: `两端 PE 所选 VRF 的 Route Target（RT）不一致（PE-A: ${a.rt}，PE-B: ${b.rt}），请在 PE 角色向导「BGP 配置（LAN）」中调整为相同 RT`,
      },
    };
  }

  const meta = buildSrv6RdRtMetaFromPeEndpoints(args) ?? args.fallbackMeta ?? null;
  if (!meta) {
    const hints = [
      args.peACfg ? formatEndpointMissingHint('PE-A', a.rd, a.rt) : null,
      args.peBCfg ? formatEndpointMissingHint('PE-B', b.rd, b.rt) : null,
    ].filter((x): x is string => Boolean(x));
    const hintPrefix = hints.length > 0 ? `（${hints.join('，')}）` : '';
    return {
      meta: null,
      issue: {
        code: 'missing',
        title: `尚未从 PE 读到完整 RD/RT${hintPrefix}`,
        description:
          '请在各端 PE 角色向导第 2 步「LAN 侧配置 → BGP 配置（LAN）」中填写 Route Distinguisher（RD）与 Route Target（RT），且两端 RT 须一致；保存后再回到本向导选择内网口。',
        toastMessage:
          '请在 PE 角色向导第 2 步「BGP 配置（LAN）」中为所选内网 VRF 配置 RD 与 RT，再返回本向导选择内网口',
      },
    };
  }

  const err = validateSrv6RdRtMeta(meta);
  if (err) {
    const peA = String(meta.rdMap?.peA ?? '').trim();
    const peB = String(meta.rdMap?.peB ?? '').trim();
    if (peA && peA === peB) {
      return {
        meta,
        issue: {
          code: 'same_rd',
          title: `PE-A 与 PE-B 的 RD 不能相同（当前均为 ${peA}）`,
          description:
            '两端所选内网 VRF 当前配置的 Route Distinguisher（RD）相同，会导致 VPN 路由标识冲突。请前往任一端 PE 角色向导第 2 步「LAN 侧配置 → BGP 配置（LAN）」修改 RD 后，再返回本向导。',
          toastMessage: `PE-A 与 PE-B 的 RD 不能相同（当前均为 ${peA}），请前往任一端 PE 角色向导第 2 步「BGP 配置（LAN）」修改 RD`,
        },
      };
    }
    return {
      meta,
      issue: {
        code: 'invalid_format',
        title: err,
        description: '请前往 PE 角色向导第 2 步「LAN 侧配置 → BGP 配置（LAN）」检查并修正 RD / RT 配置。',
        toastMessage: err,
      },
    };
  }

  return { meta, issue: null };
};
