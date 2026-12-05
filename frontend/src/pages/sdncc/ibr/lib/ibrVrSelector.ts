import {
  formatIbrVrShortUuid,
  ibrVrRowId,
  ibrVrRowManagementIp,
  ibrVrRowName,
  ibrVrRowRole,
  isIbrVrStopped,
  normalizeVrRoleLabel,
  type IbrVrRow,
} from './ibrVrCatalog';

export type IbrVrSelectOption<T extends IbrVrRow = IbrVrRow> = {
  value: string;
  label: string;
  disabled?: boolean;
  isStopped: boolean;
  isDuplicateName: boolean;
  role: string;
  managementIp: string | null;
  row: T;
};

export type BuildIbrVrSelectOptionsParams<T extends IbrVrRow = IbrVrRow> = {
  preserveUuids?: ReadonlyArray<string | null | undefined>;
  includeStopped?: boolean;
  disablePreservedStopped?: boolean;
  getName?: (row: T) => string;
  getRole?: (row: T) => string;
  formatBaseLabel?: (ctx: {
    row: T;
    uuid: string;
    name: string;
    role: string;
    managementIp: string;
    isStopped: boolean;
    isDuplicateName: boolean;
  }) => string;
  baseLabelAlreadyHasRole?: boolean;
  baseLabelAlreadyHasMgmtIp?: boolean;
};

type PreparedVrEntry<T extends IbrVrRow> = {
  row: T;
  uuid: string;
  name: string;
  role: string;
  managementIp: string;
  isStopped: boolean;
};

/**
 * 统一构造 IBR 业务选择器的下拉选项：
 * 1. 新建/关联场景默认过滤 stopped 实例；编辑/scoped 场景保留已绑定 UUID 并标注 `[已停止]`；
 * 2. 列表中存在同名实例（忽略大小写和首尾空格）时，自动追加短 UUID 与角色/管理 IP 消除歧义。
 */
export function buildIbrVrSelectOptions<T extends IbrVrRow = IbrVrRow>(
  rows: ReadonlyArray<T> | null | undefined,
  params?: BuildIbrVrSelectOptionsParams<T>,
): IbrVrSelectOption<T>[] {
  const preserveSet = new Set(
    (params?.preserveUuids || []).map((v) => String(v || '').trim()).filter(Boolean),
  );
  const includeStopped = params?.includeStopped === true;
  const disablePreservedStopped = params?.disablePreservedStopped !== false;

  const seenUuids = new Set<string>();
  const kept: PreparedVrEntry<T>[] = [];
  for (const row of rows || []) {
    if (!row || typeof row !== 'object') continue;
    const uuid = ibrVrRowId(row);
    if (!uuid || seenUuids.has(uuid)) continue;
    seenUuids.add(uuid);

    const rawName = params?.getName ? params.getName(row) : ibrVrRowName(row);
    const name = String(rawName || '').trim() || uuid;
    const role = String(params?.getRole ? params.getRole(row) : ibrVrRowRole(row)).trim();
    const managementIp = ibrVrRowManagementIp(row);
    const isStopped = isIbrVrStopped(row);

    if (!includeStopped && isStopped && !preserveSet.has(uuid)) {
      continue;
    }

    kept.push({ row, uuid, name, role, managementIp, isStopped });
  }

  const nameCounts = new Map<string, number>();
  for (const item of kept) {
    const key = item.name.trim().toLowerCase();
    if (!key) continue;
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  // 非 stopped 在前，stopped 排后，保持各自原始相对顺序
  const ordered = [
    ...kept.filter((item) => !item.isStopped),
    ...kept.filter((item) => item.isStopped),
  ];

  return ordered.map((item) => {
    const key = item.name.trim().toLowerCase();
    const isDuplicateName = key.length > 0 && (nameCounts.get(key) ?? 0) > 1;
    const base = params?.formatBaseLabel
      ? params.formatBaseLabel({
          row: item.row,
          uuid: item.uuid,
          name: item.name,
          role: item.role,
          managementIp: item.managementIp,
          isStopped: item.isStopped,
          isDuplicateName,
        })
      : item.name;

    let label = base;
    if (isDuplicateName) {
      const parts = [`#${formatIbrVrShortUuid(item.uuid)}`];
      if (!params?.baseLabelAlreadyHasRole && item.role) {
        parts.push(normalizeVrRoleLabel(item.role));
      }
      if (!params?.baseLabelAlreadyHasMgmtIp && item.managementIp) {
        parts.push(item.managementIp);
      }
      label = `${base} (${parts.join(' · ')})`;
    }
    if (item.isStopped) {
      label = `${label} [已停止]`;
    }

    const option: IbrVrSelectOption<T> = {
      value: item.uuid,
      label,
      isStopped: item.isStopped,
      isDuplicateName,
      role: item.role,
      managementIp: item.managementIp || null,
      row: item.row,
    };
    if (item.isStopped && !includeStopped && disablePreservedStopped) {
      option.disabled = true;
    }
    return option;
  });
}
