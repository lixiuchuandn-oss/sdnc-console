/**
 * HA 组运行时巡检：经设备 local-web 读 `do show vrrp instances/groups`，
 * 只关心本组 vrid / group_id 的主备角色、track、VIP，不扫 SRv6。
 */
import {
  ibrLocalWebClient,
  IbrLocalWebError,
  type IbrForwardingVrrpResult,
} from './ibrLocalWebClient';
import {
  hasVrrpGroupsShow,
  hasVrrpInstancesShow,
  hasVrrpLiveShow,
  parseVrrpGroupsShow,
  parseVrrpInstancesShow,
  type ParsedVrrpGroup,
  type ParsedVrrpInstance,
} from '../../utils/parseVrrpShow';
import type { HaGroupVrrpIntent } from './haGroupVrrpIntent';

export type HaLiveStepKey = 'role' | 'track' | 'vip';
export type HaLiveStepStatus = 'pass' | 'warn' | 'fail' | 'skip';
export type HaLiveVerdict =
  | 'healthy'
  | 'failover_active'
  | 'degraded_takeover'
  | 'critical'
  | 'unknown';
export type HaLiveInstancesReason = 'vbras_down' | 'unread';

export type HaLiveStep = {
  key: HaLiveStepKey;
  status: HaLiveStepStatus;
  message: string;
};

export type HaLiveMemberSnapshot = {
  role: 'primary' | 'backup';
  vrUuid: string;
  name: string | null;
  reachable: boolean;
  error?: string;
  /** 平台目录（vr_cache_basic）同步的成员健康状态，如 ONLINE / OFFLINE */
  healthStatus?: string | null;
  /** 本组拥有实例的汇总角色；多实例状态不一致时为 MIXED */
  state: string | null;
  /** 本组拥有的 sync group 汇总状态（如 MASTER / BACKUP / FAULT / MIXED） */
  groupState?: string | null;
  /** instancesReadable === false 时的主要原因 */
  instancesReason?: HaLiveInstancesReason | null;
  /** show vrrp instances 失败摘要（去掉冗余用法提示） */
  instancesError?: string | null;
  /** 兼容字段：首个拥有实例的 Virtual Router ID */
  vrid: number | null;
  /** 本组拥有实例的 Virtual Router ID（不是 keepalived 实例序号） */
  memberVrids: number[];
  /** 本组拥有的 sync group id（可多个） */
  groupIds: number[];
  virtualIps: string[];
  /** 本组每个实例的每条 VIP 均已挂载 */
  vipInstalled: boolean;
  /** 任一条 VIP 已挂载（备端脑裂） */
  anyVipInstalled: boolean;
  trackStatus: string | null;
  trackCommand: string | null;
  /** track 目标网关；多组时逗号拼接 */
  trackGateway: string | null;
  /** show vrrp groups 是否解析到 Sync Group（失败时 track 不得 skip） */
  groupsReadable: boolean;
  /** show vrrp instances 是否解析到本组实例（失败时角色/VIP 不得当成「无」） */
  instancesReadable: boolean;
  /** 有跟踪脚本但未读到 Status */
  trackIncomplete: boolean;
  /** 仅含意图所属的实例 / group，便于私有云多组展示 */
  instances: ParsedVrrpInstance[];
  groups: ParsedVrrpGroup[];
};

export type HaGroupLiveReport = {
  groupId: string;
  name: string;
  lifecycleStatus: string;
  side: string | null;
  members: HaLiveMemberSnapshot[];
  steps: HaLiveStep[];
  checkedAt: string;
  verdict: HaLiveVerdict;
  summary: string;
  riskNote?: string | null;
};

/** 只取该成员自己的意图标识，避免把对端 vrid/group_id 算进本机过滤集 */
export function ownedVrrpIdsForMember(
  member: HaGroupVrrpIntent['members'][number] | undefined | null,
): { vrids: Set<number>; groupIds: Set<number> } {
  const vrids = new Set<number>();
  const groupIds = new Set<number>();
  if (!member) return { vrids, groupIds };
  for (const inst of member.instances || []) {
    if (Number.isFinite(inst.vrid)) vrids.add(inst.vrid);
  }
  for (const g of member.groups || []) {
    if (Number.isFinite(g.group_id)) groupIds.add(g.group_id);
  }
  return { vrids, groupIds };
}

/** @deprecated 仅兼容旧调用；live 巡检请用 ownedVrrpIdsForMember */
export function ownedVrrpIds(intent: HaGroupVrrpIntent): { vrids: Set<number>; groupIds: Set<number> } {
  const vrids = new Set<number>();
  const groupIds = new Set<number>();
  for (const member of intent.members || []) {
    const owned = ownedVrrpIdsForMember(member);
    for (const v of owned.vrids) vrids.add(v);
    for (const g of owned.groupIds) groupIds.add(g);
  }
  return { vrids, groupIds };
}

function pickInstances(
  rows: ParsedVrrpInstance[],
  vrids: Set<number>,
  groupIds: Set<number>,
): ParsedVrrpInstance[] {
  const byVrid = rows.filter((r) => r.vrid != null && vrids.has(r.vrid));
  if (byVrid.length) return byVrid;
  const bySync = rows.filter((r) => r.syncGroup != null && groupIds.has(r.syncGroup));
  if (bySync.length) return bySync;
  // 仅当本机只有一条实例、且未带 VRID / Sync group 时，才把该条当作本组（避免 VRID 配错误通过）
  if (vrids.size === 1 && rows.length === 1) {
    const only = rows[0]!;
    if (only.vrid == null && only.syncGroup == null) return rows;
  }
  return [];
}

function pickGroups(rows: ParsedVrrpGroup[], groupIds: Set<number>): ParsedVrrpGroup[] {
  return rows.filter((r) => r.groupId != null && groupIds.has(r.groupId));
}

function rollupMemberState(owned: ParsedVrrpInstance[]): string | null {
  const states = [
    ...new Set(owned.map((r) => String(r.state || '').toUpperCase()).filter(Boolean)),
  ];
  if (states.length === 0) return null;
  if (states.length === 1) return states[0]!;
  return 'MIXED';
}

function rollupGroupState(owned: ParsedVrrpGroup[]): string | null {
  const states = [
    ...new Set(owned.map((g) => String(g.state || '').toUpperCase()).filter(Boolean)),
  ];
  if (states.length === 0) return null;
  if (states.length === 1) return states[0]!;
  return 'MIXED';
}

function isVbrasDownText(text: string): boolean {
  return (
    /clib_socket_init/i.test(text) ||
    /cli\.sock['"`\s):,-]*(?:Connection refused|No such file)/i.test(text) ||
    /failed to connect.*cli\.sock/i.test(text)
  );
}

function extractConciseInstancesError(raw: string, fallbackError?: string): string | null {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        Boolean(line) &&
        !/^(?:Usage:\s*sed|Try 'sed|-\s*[a-zA-Z],|--help)/i.test(line),
    );
  const picked =
    lines.find((line) => isVbrasDownText(line)) ||
    lines.find((line) =>
      /(?:error|fail|refused|no such file|unknown command|cannot|unable)/i.test(line),
    ) ||
    String(fallbackError || '').trim();
  if (!picked) return null;
  return picked.length > 200 ? `${picked.slice(0, 199)}…` : picked;
}

function hasTrackedScripts(g: ParsedVrrpGroup): boolean {
  return (g.trackedScripts || []).length > 0;
}

function rollupTrack(owned: ParsedVrrpGroup[]): {
  trackStatus: string | null;
  trackCommand: string | null;
  trackGateway: string | null;
  trackIncomplete: boolean;
} {
  const incomplete = owned.filter((g) => hasTrackedScripts(g) && !g.scriptStatus);
  const withStatus = owned.filter((g) => g.scriptStatus);
  const gateways = [
    ...new Set(owned.map((g) => g.trackGateway).filter((x): x is string => Boolean(x))),
  ];
  const commands = [
    ...new Set(owned.map((g) => g.scriptCommand).filter((x): x is string => Boolean(x))),
  ];
  if (incomplete.length) {
    return {
      trackStatus: null,
      trackCommand: commands[0] || null,
      trackGateway: gateways.length ? gateways.join(', ') : null,
      trackIncomplete: true,
    };
  }
  if (!withStatus.length) {
    return { trackStatus: null, trackCommand: null, trackGateway: null, trackIncomplete: false };
  }
  const bad = withStatus.find((g) => !/^good$/i.test(String(g.scriptStatus)));
  return {
    trackStatus: bad ? String(bad.scriptStatus) : String(withStatus[0]!.scriptStatus),
    trackCommand: commands[0] || null,
    trackGateway: gateways.length ? gateways.join(', ') : null,
    trackIncomplete: false,
  };
}

function extractRaws(data: IbrForwardingVrrpResult | null): { instancesRaw: string; groupsRaw: string } {
  const rec = (data || {}) as IbrForwardingVrrpResult & {
    instancesRaw?: string;
    groupsRaw?: string;
    instances_raw?: string;
    groups_raw?: string;
  };
  const instancesField = String(rec.instancesRaw || rec.instances_raw || '');
  const groupsField = String(rec.groupsRaw || rec.groups_raw || '');
  const fallback = String(rec.raw || '');
  return {
    instancesRaw: hasVrrpInstancesShow(instancesField)
      ? instancesField
      : hasVrrpInstancesShow(fallback)
        ? fallback
        : instancesField,
    // groups 不得回退到 running-config / instances show，避免把「没读到 groups」当成无 track
    groupsRaw: hasVrrpGroupsShow(groupsField) ? groupsField : groupsField,
  };
}

export function snapshotFromVrrpPayload(options: {
  role: 'primary' | 'backup';
  vrUuid: string;
  name: string | null;
  healthStatus?: string | null;
  data: IbrForwardingVrrpResult | null;
  error?: string;
  vrids: Set<number>;
  groupIds: Set<number>;
}): HaLiveMemberSnapshot {
  const { role, vrUuid, name, data, error, vrids, groupIds } = options;
  const normHealth =
    options.healthStatus != null && String(options.healthStatus).trim()
      ? String(options.healthStatus).trim().toUpperCase()
      : null;
  const empty = (message: string): HaLiveMemberSnapshot => ({
    role,
    vrUuid,
    name,
    reachable: false,
    error: message,
    healthStatus: normHealth,
    state: null,
    groupState: null,
    instancesReason: null,
    instancesError: null,
    vrid: null,
    memberVrids: [],
    groupIds: [],
    virtualIps: [],
    vipInstalled: false,
    anyVipInstalled: false,
    trackStatus: null,
    trackCommand: null,
    trackGateway: null,
    groupsReadable: false,
    instancesReadable: false,
    trackIncomplete: false,
    instances: [],
    groups: [],
  });
  if (!data) return empty(error || '未能读取设备 VRRP');
  const { instancesRaw, groupsRaw } = extractRaws(data);
  const instancesLive = hasVrrpInstancesShow(instancesRaw);
  const groupsLive = hasVrrpGroupsShow(groupsRaw);
  const live = instancesLive || groupsLive || hasVrrpLiveShow(instancesRaw) || hasVrrpLiveShow(groupsRaw);
  if (!live) {
    return empty(
      error || data.error || '设备未返回 show vrrp 运行状态（请确认 local-web 已支持 do show vrrp）',
    );
  }
  const ownedInstances = pickInstances(parseVrrpInstancesShow(instancesRaw), vrids, groupIds);
  const ownedGroups = pickGroups(parseVrrpGroupsShow(groupsRaw), groupIds);
  const track = rollupTrack(ownedGroups);
  const memberVrids = [
    ...new Set(ownedInstances.map((i) => i.vrid).filter((n): n is number => n != null)),
  ].sort((a, b) => a - b);
  if (!memberVrids.length && ownedInstances.length && vrids.size === 1) {
    memberVrids.push([...vrids][0]!);
  }
  const ownedGroupIds = [
    ...new Set(ownedGroups.map((g) => g.groupId).filter((n): n is number => n != null)),
  ].sort((a, b) => a - b);
  const virtualIps = [...new Set(ownedInstances.flatMap((i) => i.virtualIps))];
  const groupsReadable = groupsLive;
  const instancesReadable = ownedInstances.length > 0;
  const groupState = rollupGroupState(ownedGroups);
  const missingOwnedGroup = groupsLive && groupIds.size > 0 && ownedGroups.length === 0;
  let instancesReason: HaLiveInstancesReason | null = null;
  let instancesError: string | null = null;
  if (!instancesReadable) {
    const rawBase = instancesRaw || String(data.raw || '');
    const errText = [rawBase, String(data.error || ''), String(error || '')]
      .filter(Boolean)
      .join('\n');
    instancesReason = isVbrasDownText(errText) ? 'vbras_down' : 'unread';
    instancesError = extractConciseInstancesError(rawBase, error || data.error);
  }
  return {
    role,
    vrUuid,
    name,
    reachable: true,
    healthStatus: normHealth,
    state: rollupMemberState(ownedInstances),
    groupState,
    instancesReason,
    instancesError,
    vrid: ownedInstances[0]?.vrid ?? memberVrids[0] ?? null,
    memberVrids,
    groupIds: ownedGroupIds,
    virtualIps,
    vipInstalled: ownedInstances.length > 0 && ownedInstances.every((i) => i.vipInstalled),
    anyVipInstalled: ownedInstances.some((i) => i.anyVipInstalled),
    trackStatus: track.trackStatus,
    trackCommand: track.trackCommand,
    trackGateway: track.trackGateway,
    groupsReadable,
    instancesReadable,
    trackIncomplete: track.trackIncomplete || missingOwnedGroup || (groupIds.size > 0 && !groupsLive),
    instances: ownedInstances,
    groups: ownedGroups,
  };
}

/** 按「意图主/意图备 名称（uuid）」格式化成员展示；无名称或名称等于 uuid 时只保留 uuid，避免重复。 */
export function formatHaMemberLabel(
  m: Pick<HaLiveMemberSnapshot, 'role' | 'name' | 'vrUuid'> | undefined,
): string {
  if (!m) return '—';
  const roleText = m.role === 'primary' ? '意图主' : '意图备';
  const uuid = String(m.vrUuid || '').trim();
  const rawName = String(m.name || '').trim();
  const displayName = rawName && rawName !== uuid ? rawName : '';
  if (displayName && uuid) return `${roleText} ${displayName}（${uuid}）`;
  if (displayName) return `${roleText} ${displayName}`;
  if (uuid) return `${roleText} ${uuid}`;
  return roleText;
}

function isMemberConfirmedDown(m: HaLiveMemberSnapshot | undefined): boolean {
  if (!m || !m.reachable) return true;
  const instState = String(m.state || '').toUpperCase();
  const gState = String(m.groupState || '').toUpperCase();
  if (m.instancesReadable === false) {
    if (m.instancesReason === 'vbras_down') return true;
    if (gState === 'FAULT') return true;
    // 防陈旧 agent 缓存引发假单机：若 sync group 明确显示 MASTER，不得只凭 OFFLINE 当作对端已停机
    if (String(m.healthStatus || '').toUpperCase() === 'OFFLINE' && gState !== 'MASTER') {
      return true;
    }
    return false;
  }
  if (instState === 'FAULT') return true;
  return false;
}

function hasStrongDownEvidence(m: HaLiveMemberSnapshot): boolean {
  return (
    m.reachable &&
    (m.instancesReadable !== false ||
      m.instancesReason === 'vbras_down' ||
      String(m.groupState || '').toUpperCase() === 'FAULT')
  );
}

function describeMemberDownReason(m: HaLiveMemberSnapshot | undefined): string {
  if (!m) return '成员缺失';
  const health = String(m.healthStatus || '').toUpperCase();
  if (!m.reachable) {
    const parts = ['管理口不可达'];
    if (health === 'OFFLINE') parts.push('控制器离线');
    return parts.join('、');
  }
  const parts: string[] = [];
  if (m.instancesReason === 'vbras_down') parts.push('数据面 VBRAS 未运行');
  if (String(m.state || '').toUpperCase() === 'FAULT') parts.push('VRRP 实例 FAULT');
  else if (String(m.groupState || '').toUpperCase() === 'FAULT') parts.push('VRRP 组 FAULT');
  if (health === 'OFFLINE') parts.push('控制器离线');
  return parts.length ? parts.join('、') : '状态异常';
}

type SingleTakeoverPair = {
  active: HaLiveMemberSnapshot;
  peer: HaLiveMemberSnapshot;
  peerUnreachable: boolean;
};

function findSingleTakeoverPair(members: HaLiveMemberSnapshot[]): SingleTakeoverPair | null {
  if (members.length !== 2) return null;
  if (
    members.some(
      (m) =>
        m.reachable &&
        m.instancesReadable !== false &&
        String(m.state || '').toUpperCase() === 'MIXED',
    )
  ) {
    return null;
  }
  const masters = members.filter(
    (m) =>
      m.reachable &&
      m.instancesReadable !== false &&
      String(m.state || '').toUpperCase() === 'MASTER',
  );
  if (masters.length !== 1) return null;
  const active = masters[0]!;
  const peer = members.find((m) => m !== active)!;
  if (!isMemberConfirmedDown(peer)) return null;
  return { active, peer, peerUnreachable: !peer.reachable };
}

export function evaluateHaLiveSteps(members: HaLiveMemberSnapshot[]): HaLiveStep[] {
  const primary = members.find((m) => m.role === 'primary');
  const backup = members.find((m) => m.role === 'backup');
  const label = formatHaMemberLabel;
  const takeover = findSingleTakeoverPair(members);

  const roleStep = (): HaLiveStep => {
    if (takeover) {
      const reason = describeMemberDownReason(takeover.peer);
      if (takeover.active.role === 'backup') {
        return {
          key: 'role',
          status: 'warn',
          message: `${label(takeover.active)} 已接管为 MASTER；${label(takeover.peer)} ${reason}（无冗余）`,
        };
      }
      return {
        key: 'role',
        status: 'warn',
        message: `${label(takeover.active)} 维持 MASTER（单机运行）；${label(takeover.peer)} ${reason}（无冗余）`,
      };
    }
    if (!primary?.reachable) {
      return { key: 'role', status: 'fail', message: `${label(primary)}：${primary?.error || '不可达'}` };
    }
    if (!backup?.reachable) {
      return { key: 'role', status: 'fail', message: `${label(backup)}：${backup?.error || '不可达'}` };
    }
    const unreadInst = members.filter((m) => m.reachable && m.instancesReadable === false);
    if (unreadInst.length) {
      const hasMaster = members.some(
        (m) =>
          m.reachable &&
          m.instancesReadable !== false &&
          String(m.state || '').toUpperCase() === 'MASTER',
      );
      return {
        key: 'role',
        status: 'fail',
        message: unreadInst
          .map((m) =>
            hasMaster
              ? `${label(m)} 未读到 show vrrp instances，无法排除双主风险`
              : `${label(m)} 未读到 show vrrp instances`,
          )
          .join('；'),
      };
    }
    if (members.some((m) => String(m.state || '').toUpperCase() === 'MIXED')) {
      return {
        key: 'role',
        status: 'fail',
        message: `同设备多实例角色不一致：${label(primary)}=${primary.state || '无'}，${label(backup)}=${
          backup.state || '无'
        }`,
      };
    }
    const states = members.map((m) => String(m.state || '').toUpperCase());
    const masterCount = states.filter((s) => s === 'MASTER').length;
    const backupCount = states.filter((s) => s === 'BACKUP').length;
    if (masterCount === 1 && backupCount === 1) {
      const master = members.find((m) => String(m.state).toUpperCase() === 'MASTER')!;
      const slave = members.find((m) => String(m.state).toUpperCase() === 'BACKUP')!;
      if (master.role === 'backup') {
        return {
          key: 'role',
          status: 'warn',
          message: `已发生主备切换：${label(master)} = MASTER（接管中），${label(slave)} = BACKUP`,
        };
      }
      return {
        key: 'role',
        status: 'pass',
        message: `${label(master)} = MASTER，${label(slave)} = BACKUP`,
      };
    }
    return {
      key: 'role',
      status: 'fail',
      message: `当前 ${label(primary)}=${primary.state || '无'}，${label(backup)}=${backup.state || '无'}（期望一主一备）`,
    };
  };

  const trackStep = (): HaLiveStep => {
    if (takeover) {
      const a = takeover.active;
      const reason = describeMemberDownReason(takeover.peer);
      if (a.groupsReadable === false) {
        return { key: 'track', status: 'fail', message: `${label(a)} 未读到 show vrrp groups` };
      }
      if (a.trackStatus && !/^good$/i.test(a.trackStatus)) {
        return {
          key: 'track',
          status: 'fail',
          message: `${label(a)} track=${a.trackStatus}${a.trackGateway ? `（${a.trackGateway}）` : ''}`,
        };
      }
      if (a.trackIncomplete) {
        return { key: 'track', status: 'fail', message: `${label(a)} 未读到本组 track 状态` };
      }
      if (!a.trackStatus) {
        return {
          key: 'track',
          status: 'skip',
          message: `未读到 VRRP Script Status（可能无 track；${label(takeover.peer)} ${reason}，未校验）`,
        };
      }
      return {
        key: 'track',
        status: 'warn',
        message: `${label(a)} ${a.trackStatus}${a.trackGateway ? ` → ${a.trackGateway}` : ''}；${label(takeover.peer)} ${reason}，未校验`,
      };
    }
    const missing = members.filter((m) => m.reachable && !m.trackStatus);
    const bad = members.filter((m) => m.trackStatus && !/^good$/i.test(m.trackStatus));
    const unreadGroups = members.filter((m) => m.reachable && m.groupsReadable === false);
    const incomplete = members.filter((m) => m.trackIncomplete);
    if (members.some((m) => !m.reachable)) {
      return { key: 'track', status: 'fail', message: '主备未全部读到 live VRRP，无法判断 track' };
    }
    if (unreadGroups.length) {
      return {
        key: 'track',
        status: 'fail',
        message: unreadGroups.map((m) => `${label(m)} 未读到 show vrrp groups`).join('；'),
      };
    }
    if (bad.length) {
      return {
        key: 'track',
        status: 'fail',
        message: bad
          .map((m) => `${label(m)} track=${m.trackStatus}${m.trackGateway ? `（${m.trackGateway}）` : ''}`)
          .join('；'),
      };
    }
    if (incomplete.length) {
      return {
        key: 'track',
        status: 'fail',
        message: incomplete.map((m) => `${label(m)} 未读到本组 track 状态`).join('；'),
      };
    }
    if (missing.length === members.length) {
      return { key: 'track', status: 'skip', message: '未读到 VRRP Script Status（可能无 track）' };
    }
    if (missing.length) {
      return {
        key: 'track',
        status: 'fail',
        message: missing.map((m) => `${label(m)} 未读到 track 状态`).join('；'),
      };
    }
    return {
      key: 'track',
      status: 'pass',
      message: members
        .map((m) => `${label(m)} ${m.trackStatus}${m.trackGateway ? ` → ${m.trackGateway}` : ''}`)
        .join('；'),
    };
  };

  const vipStep = (): HaLiveStep => {
    if (takeover) {
      const vips = takeover.active.virtualIps.join(', ');
      if (!takeover.active.vipInstalled || takeover.active.virtualIps.length === 0) {
        return {
          key: 'vip',
          status: 'fail',
          message: `${label(takeover.active)} 为 MASTER 但 VIP 未全部挂载${vips ? `（${vips}）` : ''}`,
        };
      }
      if (takeover.peer.anyVipInstalled || takeover.peer.vipInstalled) {
        return {
          key: 'vip',
          status: 'fail',
          message: `MASTER 已挂载 ${vips}，但 ${label(takeover.peer)} 也挂了 VIP`,
        };
      }
      const reason = describeMemberDownReason(takeover.peer);
      const verb = takeover.active.role === 'backup' ? '接管并挂载' : '挂载';
      if (takeover.peerUnreachable) {
        return {
          key: 'vip',
          status: 'warn',
          message: `已由 ${label(takeover.active)} ${verb} ${vips}；对端不可达，无法排除双挂 VIP / 脑裂风险，请确认对端已停机`,
        };
      }
      if (!hasStrongDownEvidence(takeover.peer)) {
        return {
          key: 'vip',
          status: 'warn',
          message: `已由 ${label(takeover.active)} ${verb} ${vips}（对端${reason}，未读到 VRRP 实例，建议确认对端未挂 VIP）`,
        };
      }
      return {
        key: 'vip',
        status: 'pass',
        message: `已由 ${label(takeover.active)} ${verb} ${vips}（对端${reason}）`,
      };
    }
    if (members.some((m) => !m.reachable)) {
      return { key: 'vip', status: 'fail', message: '主备未全部读到 live VRRP，无法判断 VIP' };
    }
    const master = members.find((m) => String(m.state).toUpperCase() === 'MASTER');
    const others = members.filter((m) => m !== master);
    if (!master) {
      const unreadInst = members.filter((m) => m.reachable && m.instancesReadable === false);
      if (unreadInst.length) {
        return {
          key: 'vip',
          status: 'fail',
          message: unreadInst.map((m) => `${label(m)} 未读到 show vrrp instances，无法确认 VIP 挂载`).join('；'),
        };
      }
      return { key: 'vip', status: 'fail', message: '没有 MASTER，无法确认 VIP 挂载' };
    }
    if (!master.vipInstalled || master.virtualIps.length === 0) {
      return {
        key: 'vip',
        status: 'fail',
        message: `${label(master)} 为 MASTER 但 VIP 未全部挂载${
          master.virtualIps.length ? `（${master.virtualIps.join(', ')}）` : ''
        }`,
      };
    }
    const split = others.filter((m) => m.anyVipInstalled || m.vipInstalled);
    if (split.length) {
      return {
        key: 'vip',
        status: 'fail',
        message: `MASTER 已挂载 ${master.virtualIps.join(', ')}，但 ${split
          .map((m) => label(m))
          .join('、')} 也挂了 VIP`,
      };
    }
    const unreadOthers = others.filter((m) => m.reachable && m.instancesReadable === false);
    if (unreadOthers.length) {
      return {
        key: 'vip',
        status: 'warn',
        message: `${label(master)} 已挂载 ${master.virtualIps.join(', ')}；但 ${unreadOthers
          .map((m) => label(m))
          .join('、')} 未读到 show vrrp instances，无法排除双挂 VIP 风险`,
      };
    }
    if (master.role === 'backup') {
      return {
        key: 'vip',
        status: 'pass',
        message: `已由 ${label(master)} 接管并挂载 ${master.virtualIps.join(', ')}（原意图主未持 VIP）`,
      };
    }
    return {
      key: 'vip',
      status: 'pass',
      message: `${label(master)} 已挂载 ${master.virtualIps.join(', ')}`,
    };
  };

  return [roleStep(), trackStep(), vipStep()];
}

export function evaluateHaLiveVerdict(
  members: HaLiveMemberSnapshot[],
  steps: HaLiveStep[],
): { verdict: HaLiveVerdict; summary: string; riskNote: string | null } {
  if (!members.length) {
    return { verdict: 'unknown', summary: '暂无巡检成员数据', riskNote: null };
  }
  const failedSteps = steps.filter((s) => s.status === 'fail');
  if (failedSteps.length) {
    return {
      verdict: 'critical',
      summary: failedSteps.map((s) => s.message).join('；'),
      riskNote: null,
    };
  }
  const label = formatHaMemberLabel;
  const takeover = findSingleTakeoverPair(members);
  if (takeover) {
    const reason = describeMemberDownReason(takeover.peer);
    const summary =
      takeover.active.role === 'backup'
        ? `${label(takeover.peer)} ${reason}，已由 ${label(takeover.active)} 接管（无冗余）`
        : `${label(takeover.peer)} ${reason}，当前由 ${label(takeover.active)} 单机运行（无冗余）`;
    const riskNote = takeover.peerUnreachable
      ? '无法排除双挂 VIP / 脑裂风险，请确认对端已停机'
      : !hasStrongDownEvidence(takeover.peer)
        ? '对端未读到 VRRP 实例且缺少数据面停机证据，无法排除双挂 VIP / 脑裂风险，请确认对端状态'
        : null;
    return { verdict: 'degraded_takeover', summary, riskNote };
  }
  const primary = members.find((m) => m.role === 'primary');
  const backup = members.find((m) => m.role === 'backup');
  if (
    backup &&
    backup.reachable &&
    backup.instancesReadable !== false &&
    String(backup.state || '').toUpperCase() === 'MASTER'
  ) {
    return {
      verdict: 'failover_active',
      summary: `双机在线，已切换至 ${label(backup)} 运行（冗余正常）`,
      riskNote: null,
    };
  }
  if (
    primary &&
    primary.reachable &&
    primary.instancesReadable !== false &&
    String(primary.state || '').toUpperCase() === 'MASTER'
  ) {
    const hasSkip = steps.some((s) => s.status === 'skip');
    return {
      verdict: 'healthy',
      summary: hasSkip
        ? `主备状态正常，${label(primary)} 为 MASTER 且 VIP 已挂载（部分检查项已跳过）`
        : `主备状态正常，${label(primary)} 为 MASTER 且 VIP 已挂载`,
      riskNote: null,
    };
  }
  return { verdict: 'unknown', summary: '运行时状态待确认', riskNote: null };
}

async function loadDeviceVrrp(
  vrUuid: string,
): Promise<{ data: IbrForwardingVrrpResult | null; error?: string }> {
  try {
    const managementIp = await ibrLocalWebClient.getManagementIpForVr(vrUuid);
    const data = await ibrLocalWebClient.getForwardingVrrp(managementIp);
    if (data?.error) return { data, error: String(data.error) };
    return { data };
  } catch (e) {
    const msg =
      e instanceof IbrLocalWebError
        ? e.message
        : e instanceof Error
          ? e.message
          : '读取设备 VRRP 失败';
    return { data: null, error: msg };
  }
}

export async function collectHaLiveMembers(options: {
  intent: HaGroupVrrpIntent;
  names: Partial<Record<'primary' | 'backup', string | null>>;
  healthStatuses?: Partial<Record<'primary' | 'backup', string | null>>;
}): Promise<HaLiveMemberSnapshot[]> {
  const roles = ['primary', 'backup'] as const;
  return Promise.all(
    roles.map(async (role) => {
      const member = options.intent.members.find((m) => m.role === role);
      const { vrids, groupIds } = ownedVrrpIdsForMember(member);
      const vrUuid = String(member?.vr_uuid || '').trim();
      const name = options.names[role] ?? null;
      const healthStatus = options.healthStatuses?.[role] ?? null;
      if (!vrUuid) {
        return snapshotFromVrrpPayload({
          role,
          vrUuid: '',
          name,
          healthStatus,
          data: null,
          error: '成员缺失',
          vrids,
          groupIds,
        });
      }
      const live = await loadDeviceVrrp(vrUuid);
      return snapshotFromVrrpPayload({
        role,
        vrUuid,
        name,
        healthStatus,
        data: live.data,
        error: live.error,
        vrids,
        groupIds,
      });
    }),
  );
}
