export const SRV6_TUNNEL_NAME_MAX_LEN = 64;
export const SRV6_TUNNEL_NAME_RE = /^[\u4e00-\u9fa5A-Za-z0-9._-]+$/;

/**
 * 校验 SRv6 隧道名称：
 * - 去首尾空格后非空
 * - 长度 1–64 字符
 * - 仅允许中文、ASCII 字母、数字以及 - _ .（禁止空格、/、# 等特殊字符）
 * - 可选：大小写不敏感重名检查
 */
export function validateSrv6TunnelNameValue(
  raw: unknown,
  existingNames: readonly string[] = [],
): string | null {
  const name = String(raw ?? '').trim();
  if (!name) {
    return '请输入隧道名称';
  }
  if (name.length > SRV6_TUNNEL_NAME_MAX_LEN) {
    return `隧道名称长度不能超过 ${SRV6_TUNNEL_NAME_MAX_LEN} 个字符`;
  }
  if (!SRV6_TUNNEL_NAME_RE.test(name)) {
    return '隧道名称仅支持中文、英文字母、数字以及 - _ .，不可包含空格、/、# 等特殊字符';
  }
  const lower = name.toLowerCase();
  if (existingNames.some((item) => String(item ?? '').trim().toLowerCase() === lower)) {
    return `已存在同名 SRv6 隧道：${name}`;
  }
  return null;
}

export type Srv6ConflictSlot = 'peA' | 'peB' | 'ceA' | 'ceB' | 'general';

export type Srv6ConflictItem = {
  code?: string;
  message: string;
  slot?: 'peA' | 'peB' | 'ceA' | 'ceB';
  tunnelId?: string;
  tunnelName?: string;
};

export type Srv6ConflictGroup = {
  slot: Srv6ConflictSlot;
  label: string;
  items: Array<Srv6ConflictItem & { displayMessage: string }>;
};

const CONFLICT_SLOT_ORDER: readonly Srv6ConflictSlot[] = ['peA', 'peB', 'ceA', 'ceB', 'general'];

const CONFLICT_SLOT_LABELS: Record<Srv6ConflictSlot, string> = {
  peA: 'PE-A',
  peB: 'PE-B',
  ceA: 'CE-A',
  ceB: 'CE-B',
  general: '其它冲突',
};

const LEADING_SLOT_RE = /^(PE-A|PE-B|CE-A|CE-B)[：:]\s*/i;

function resolveConflictSlot(item: Srv6ConflictItem): Srv6ConflictSlot {
  if (item.slot === 'peA' || item.slot === 'peB' || item.slot === 'ceA' || item.slot === 'ceB') {
    return item.slot;
  }
  const match = LEADING_SLOT_RE.exec(String(item.message ?? '').trim());
  if (!match) return 'general';
  const prefix = match[1].toUpperCase();
  if (prefix === 'PE-A') return 'peA';
  if (prefix === 'PE-B') return 'peB';
  if (prefix === 'CE-A') return 'ceA';
  if (prefix === 'CE-B') return 'ceB';
  return 'general';
}

function stripLeadingSlotPrefix(message: string, slot: Srv6ConflictSlot): string {
  const trimmed = String(message ?? '').trim();
  if (slot === 'general') return trimmed;
  const label = CONFLICT_SLOT_LABELS[slot];
  const re = new RegExp(`^${label}[：:]\\s*`, 'i');
  return trimmed.replace(re, '').trim() || trimmed;
}

export function groupSrv6ConflictsBySlot(
  conflicts: readonly Srv6ConflictItem[],
): Srv6ConflictGroup[] {
  const buckets = new Map<Srv6ConflictSlot, Array<Srv6ConflictItem & { displayMessage: string }>>();
  for (const item of conflicts) {
    const rawMsg = String(item?.message ?? '').trim();
    if (!rawMsg) continue;
    const slot = resolveConflictSlot(item);
    const displayMessage = stripLeadingSlotPrefix(rawMsg, slot);
    const list = buckets.get(slot) ?? [];
    list.push({ ...item, message: rawMsg, displayMessage });
    buckets.set(slot, list);
  }
  return CONFLICT_SLOT_ORDER.filter((slot) => (buckets.get(slot)?.length ?? 0) > 0).map(
    (slot) => ({
      slot,
      label: CONFLICT_SLOT_LABELS[slot],
      items: buckets.get(slot) ?? [],
    }),
  );
}

export function formatSrv6ConflictsForCopy(
  conflicts: readonly Srv6ConflictItem[],
  tunnelName?: string,
): string {
  const groups = groupSrv6ConflictsBySlot(conflicts);
  const total = groups.reduce((acc, g) => acc + g.items.length, 0);
  const title = tunnelName?.trim()
    ? `SRv6 隧道「${tunnelName.trim()}」配置冲突（共 ${total} 项）`
    : `SRv6 隧道配置冲突（共 ${total} 项）`;
  const lines: string[] = [title];
  for (const group of groups) {
    lines.push('', `[${group.label}]（${group.items.length} 项）`);
    group.items.forEach((item, idx) => {
      lines.push(`${idx + 1}. ${item.displayMessage}`);
    });
  }
  return lines.join('\n');
}
