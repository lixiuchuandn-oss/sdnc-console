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
