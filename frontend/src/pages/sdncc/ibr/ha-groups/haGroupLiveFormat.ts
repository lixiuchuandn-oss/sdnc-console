import type {
  IbrHaGroupLiveMember,
  IbrHaGroupLiveReport,
  IbrHaGroupLiveVerdict,
} from '../../../../services/ibrHaGroupApi';

export const HA_LIVE_STALE_MS = 30 * 60 * 1000;

export type HaMemberNameHint = {
  role: 'primary' | 'backup';
  vrUuid?: string | null;
  name?: string | null;
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 选出有效的 IBR 实例名称（过滤空串与「与 uuid 相同」的占位值），找不到返回空串。
 */
export function pickEffectiveIbrName(
  liveName?: string | null,
  catalogName?: string | null,
  vrUuid?: string | null,
): string {
  const uuid = String(vrUuid || '').trim();
  for (const candidate of [liveName, catalogName]) {
    const clean = String(candidate || '').trim();
    if (clean && clean !== uuid) return clean;
  }
  return '';
}

/** 按「ibr实例名称（uuid）」格式化展示；缺少有效名称或两者相同时仅保留现有字段。 */
export function formatIbrNameWithUuid(
  name?: string | null,
  vrUuid?: string | null,
): string {
  const uuid = String(vrUuid || '').trim();
  const rawName = String(name || '').trim();
  const cleanName = rawName && rawName !== uuid ? rawName : '';
  if (cleanName && uuid) return `${cleanName}（${uuid}）`;
  if (cleanName) return cleanName;
  if (uuid) return uuid;
  return '—';
}

/**
 * 兜底把检查项文案中的「意图主/备 <uuid>」补全为「意图主/备 <name>（<uuid>）」，
 * 防止后端缓存同步空档或旧接口返回裸 uuid；若文案已含名称（uuid）则不重复替换。
 */
export function enrichHaLiveStepMessage(
  message: string,
  hints: HaMemberNameHint[],
): string {
  let next = String(message || '');
  if (!next || !hints.length) return next;
  for (const hint of hints) {
    const uuid = String(hint.vrUuid || '').trim();
    const name = pickEffectiveIbrName(hint.name, undefined, uuid);
    if (!uuid || !name) continue;
    const roleText = hint.role === 'primary' ? '意图主' : '意图备';
    const barePattern = new RegExp(
      `${roleText} ${escapeRegExp(uuid)}(?![A-Za-z0-9_-])`,
      'g',
    );
    next = next.replace(barePattern, `${roleText} ${name}（${uuid}）`);
  }
  return next;
}

export type HaLiveVerdictMeta = {
  ringValue: string;
  ringTone: 'is-ok' | 'is-warn' | 'is-bad' | 'is-idle';
  bannerTitle: string;
  tagLabel: string;
  tagColor?: string;
};

/** 判断报告中是否由备节点担任存活 MASTER（true=主离线/备接管，false=主存活，undefined=无法确认）。 */
export function isPrimaryDownInReport(
  report?: Pick<IbrHaGroupLiveReport, 'members'> | null,
): boolean | undefined {
  const members = report?.members;
  if (!Array.isArray(members) || members.length === 0) return undefined;
  const backup = members.find((m) => m.role === 'backup');
  if (
    backup &&
    backup.reachable &&
    backup.instancesReadable !== false &&
    String(backup.state || '').toUpperCase() === 'MASTER'
  ) {
    return true;
  }
  const primary = members.find((m) => m.role === 'primary');
  if (
    primary &&
    primary.reachable &&
    primary.instancesReadable !== false &&
    String(primary.state || '').toUpperCase() === 'MASTER'
  ) {
    return false;
  }
  return undefined;
}

/** 从报告直接读取 verdict，兼容缺省字段时按 steps 回退推断。 */
export function inferHaLiveVerdict(
  report?: Pick<IbrHaGroupLiveReport, 'verdict' | 'steps'> | null,
): IbrHaGroupLiveVerdict {
  if (!report) return 'unknown';
  if (report.verdict) return report.verdict;
  const steps = Array.isArray(report.steps) ? report.steps : [];
  if (steps.some((s) => s.status === 'fail')) return 'critical';
  if (steps.some((s) => s.status === 'warn')) return 'degraded_takeover';
  if (steps.length > 0) return 'healthy';
  return 'unknown';
}

export function getHaLiveVerdictMeta(
  verdict: IbrHaGroupLiveVerdict | null | undefined,
  options?: { primaryDown?: boolean },
): HaLiveVerdictMeta {
  switch (verdict) {
    case 'healthy':
      return {
        ringValue: '正常',
        ringTone: 'is-ok',
        bannerTitle: '主备运行正常',
        tagLabel: '健康',
        tagColor: 'green',
      };
    case 'failover_active':
      return {
        ringValue: '已切换',
        ringTone: 'is-warn',
        bannerTitle: '已切换 · 备节点运行中',
        tagLabel: '已切换',
        tagColor: 'gold',
      };
    case 'degraded_takeover': {
      const soloPrimary = options?.primaryDown === false;
      return {
        ringValue: '降级',
        ringTone: 'is-warn',
        bannerTitle: soloPrimary ? '降级 · 主节点单机运行' : '降级 · 备节点已接管',
        tagLabel: soloPrimary ? '降级 · 单机' : '降级 · 备接管',
        tagColor: 'orange',
      };
    }
    case 'critical':
      return {
        ringValue: '异常',
        ringTone: 'is-bad',
        bannerTitle: '存在严重异常',
        tagLabel: '故障',
        tagColor: 'red',
      };
    default:
      return {
        ringValue: '—',
        ringTone: 'is-idle',
        bannerTitle: '',
        tagLabel: '未巡检',
        tagColor: undefined,
      };
  }
}

export function formatHaLiveStepSummary(counts: {
  pass: number;
  warn: number;
  fail: number;
  skip: number;
}): string {
  const parts: string[] = [];
  if (counts.pass > 0) parts.push(`${counts.pass} 通过`);
  if (counts.warn > 0) parts.push(`${counts.warn} 警告`);
  if (counts.fail > 0) parts.push(`${counts.fail} 未通过`);
  if (counts.skip > 0) parts.push(`${counts.skip} 跳过`);
  return parts.length ? parts.join(' · ') : '待巡检';
}

export function isHaLiveSnapshotStale(
  checkedAt: string | null | undefined,
  nowMs = Date.now(),
  thresholdMs = HA_LIVE_STALE_MS,
): boolean {
  if (!checkedAt) return false;
  const ts = new Date(checkedAt).getTime();
  if (Number.isNaN(ts)) return false;
  return nowMs - ts > thresholdMs;
}

export function formatHaLiveMemberRole(
  live:
    | Pick<
        IbrHaGroupLiveMember,
        'reachable' | 'instancesReadable' | 'state' | 'groupState' | 'instancesReason'
      >
    | undefined,
  hasReport: boolean,
): { text: string; tone: 'ok' | 'warn' | 'bad' | 'muted' } {
  if (!hasReport || !live) return { text: '待探测', tone: 'muted' };
  if (!live.reachable) return { text: '不可达', tone: 'bad' };
  const gState = String(live.groupState || '').toUpperCase();
  if (live.instancesReadable === false) {
    if (live.instancesReason === 'vbras_down') {
      return {
        text: gState === 'FAULT' ? 'VBRAS 未运行 · 组 FAULT' : 'VBRAS 未运行',
        tone: 'warn',
      };
    }
    if (gState === 'FAULT') return { text: 'FAULT（组）', tone: 'warn' };
    return { text: '未读到', tone: 'bad' };
  }
  const st = String(live.state || '').toUpperCase();
  if (st === 'MASTER') return { text: 'MASTER', tone: 'ok' };
  if (st === 'BACKUP') return { text: 'BACKUP', tone: 'muted' };
  if (st === 'FAULT') return { text: 'FAULT', tone: 'warn' };
  if (st === 'MIXED') return { text: 'MIXED', tone: 'bad' };
  return { text: st || '无', tone: 'muted' };
}
