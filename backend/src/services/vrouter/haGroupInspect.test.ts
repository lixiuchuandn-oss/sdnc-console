import {
  evaluateHaLiveSteps,
  evaluateHaLiveVerdict,
  formatHaMemberLabel,
  ownedVrrpIdsForMember,
  snapshotFromVrrpPayload,
  type HaLiveMemberSnapshot,
} from './haGroupInspect';
import type { HaGroupVrrpIntent } from './haGroupVrrpIntent';

const INSTANCES_MASTER = `
VRRP Instance = 1
  Sync group = 1
  State = MASTER
  Using src_ip = 12.1.1.1
  Virtual Router ID = 1
  Priority = 200
    12.1.1.254/24 dev GigabitEthernet0/8/0 scope global set
`;

const INSTANCES_BACKUP = `
VRRP Instance = 1
  Sync group = 1
  State = BACKUP
  Using src_ip = 12.1.1.2
  Virtual Router ID = 1
  Priority = 100
    12.1.1.254/24
`;

const GROUPS_GOOD = `
VRRP Sync Group = 1, MASTER
  VRRP member instances = 1
    1
  Using smtp notification = no
  VRRP Script = gateway_chk1-34113
  Command = '/usr/bin/ping' '-i' '0.2' '-c' '1' '34.1.1.3'
  Status = GOOD
`;

const GROUPS_FAULT = GROUPS_GOOD.replace('Status = GOOD', 'Status = FAULT');

const vrids = new Set([1]);
const groupIds = new Set([1]);

function member(
  role: 'primary' | 'backup',
  patch: Partial<HaLiveMemberSnapshot>,
): HaLiveMemberSnapshot {
  return {
    role,
    vrUuid: role === 'primary' ? 'vr-a' : 'vr-b',
    name: role === 'primary' ? 'CE3' : 'CE4',
    reachable: true,
    state: null,
    vrid: 1,
    memberVrids: [1],
    groupIds: [1],
    virtualIps: [],
    vipInstalled: false,
    anyVipInstalled: false,
    trackStatus: null,
    trackCommand: null,
    trackGateway: null,
    groupsReadable: true,
    instancesReadable: true,
    trackIncomplete: false,
    instances: [],
    groups: [],
    ...patch,
  };
}

describe('haGroupInspect', () => {
  it('parses live payload for owned vrid', () => {
    const snap = snapshotFromVrrpPayload({
      role: 'primary',
      vrUuid: 'vr-a',
      name: 'CE3',
      data: { instancesRaw: INSTANCES_MASTER, groupsRaw: GROUPS_GOOD },
      vrids,
      groupIds,
    });
    expect(snap.reachable).toBe(true);
    expect(snap.state).toBe('MASTER');
    expect(snap.vipInstalled).toBe(true);
    expect(snap.virtualIps).toEqual(['12.1.1.254/24']);
    expect(snap.trackStatus).toBe('GOOD');
    expect(snap.trackGateway).toBe('34.1.1.3');
    expect(snap.memberVrids).toEqual([1]);
    expect(snap.groupIds).toEqual([1]);
    expect(snap.groupsReadable).toBe(true);
    expect(snap.anyVipInstalled).toBe(true);
    expect(snap.trackIncomplete).toBe(false);
  });

  it('filters owned ids per member instead of merging peer intent', () => {
    const intent: HaGroupVrrpIntent = {
      scheme: 'srv6-segment-list-vrrp',
      side: 'local',
      members: [
        {
          role: 'primary',
          vr_uuid: 'vr-a',
          instances: [
            {
              interface: 'GigabitEthernet0/8/0',
              vrid: 1,
              virtual_ip: '12.1.1.254/24',
              priority: 200,
              preempt: true,
              advert_interval: 1,
              advert_mode: 'multicast',
            },
          ],
          groups: [{ group_id: 1, vrrp_instance: 1, track_interval: 1 }],
        },
        {
          role: 'backup',
          vr_uuid: 'vr-b',
          instances: [
            {
              interface: 'GigabitEthernet0/8/0',
              vrid: 2,
              virtual_ip: '12.1.1.254/24',
              priority: 100,
              preempt: true,
              advert_interval: 1,
              advert_mode: 'multicast',
            },
          ],
          groups: [{ group_id: 2, vrrp_instance: 2, track_interval: 1 }],
        },
      ],
    };
    const primaryOwned = ownedVrrpIdsForMember(intent.members[0]);
    const backupOwned = ownedVrrpIdsForMember(intent.members[1]);
    expect([...primaryOwned.vrids]).toEqual([1]);
    expect([...primaryOwned.groupIds]).toEqual([1]);
    expect([...backupOwned.vrids]).toEqual([2]);
    expect([...backupOwned.groupIds]).toEqual([2]);

    const snap = snapshotFromVrrpPayload({
      role: 'primary',
      vrUuid: 'vr-a',
      name: 'CE3',
      data: {
        instancesRaw: `
VRRP Instance = 1
  State = MASTER
  Virtual Router ID = 1
    12.1.1.254/24 scope global set
VRRP Instance = 2
  State = BACKUP
  Virtual Router ID = 2
    12.1.1.253/24
`,
        groupsRaw: `
VRRP Sync Group = 1, MASTER
  Status = GOOD
VRRP Sync Group = 2, BACKUP
  Status = FAULT
`,
      },
      vrids: primaryOwned.vrids,
      groupIds: primaryOwned.groupIds,
    });
    expect(snap.memberVrids).toEqual([1]);
    expect(snap.groupIds).toEqual([1]);
    expect(snap.trackStatus).toBe('GOOD');
    expect(snap.state).toBe('MASTER');
  });

  it('uses Virtual Router ID for memberVrids, not keepalived instance number', () => {
    const snap = snapshotFromVrrpPayload({
      role: 'primary',
      vrUuid: 'vr-a',
      name: 'CE3',
      data: {
        instancesRaw: `
VRRP Instance = 1
  State = MASTER
  Virtual Router ID = 10
    10.1.1.254/24 dev GigabitEthernet0/8/0 scope global set
`,
        groupsRaw: `
VRRP Sync Group = 1, MASTER
  VRRP member instances = 1
    1
  Status = GOOD
`,
      },
      vrids: new Set([10]),
      groupIds: new Set([1]),
    });
    expect(snap.vrid).toBe(10);
    expect(snap.memberVrids).toEqual([10]);
    expect(snap.groupIds).toEqual([1]);
  });

  it('does not treat groups clish error as no-track skip', () => {
    const snap = snapshotFromVrrpPayload({
      role: 'primary',
      vrUuid: 'vr-a',
      name: 'CE3',
      data: { instancesRaw: INSTANCES_MASTER, groupsRaw: 'Unknown command' },
      vrids,
      groupIds,
    });
    expect(snap.reachable).toBe(true);
    expect(snap.groupsReadable).toBe(false);
    expect(snap.trackIncomplete).toBe(true);
    const steps = evaluateHaLiveSteps([
      snap,
      member('backup', { state: 'BACKUP', groupsReadable: true, trackStatus: 'GOOD' }),
    ]);
    expect(steps.find((s) => s.key === 'track')?.status).toBe('fail');
    expect(steps.find((s) => s.key === 'track')?.message).toMatch(/show vrrp groups/);
  });

  it('fails VIP when MASTER has only a subset of addresses installed', () => {
    const steps = evaluateHaLiveSteps([
      member('primary', {
        state: 'MASTER',
        virtualIps: ['12.1.1.254/24', '12.1.1.253/24'],
        vipInstalled: false,
        anyVipInstalled: true,
        trackStatus: 'GOOD',
      }),
      member('backup', { state: 'BACKUP', vipInstalled: false, trackStatus: 'GOOD' }),
    ]);
    expect(steps.find((s) => s.key === 'vip')?.status).toBe('fail');
  });

  it('fails VIP when BACKUP has any address installed', () => {
    const steps = evaluateHaLiveSteps([
      member('primary', {
        state: 'MASTER',
        virtualIps: ['12.1.1.254/24'],
        vipInstalled: true,
        anyVipInstalled: true,
        trackStatus: 'GOOD',
      }),
      member('backup', {
        state: 'BACKUP',
        virtualIps: ['12.1.1.254/24'],
        vipInstalled: false,
        anyVipInstalled: true,
        trackStatus: 'GOOD',
      }),
    ]);
    expect(steps.find((s) => s.key === 'vip')?.status).toBe('fail');
  });

  it('passes role + track + vip when one MASTER has VIP set and both tracks GOOD', () => {
    const members = [
      member('primary', {
        state: 'MASTER',
        virtualIps: ['12.1.1.254/24'],
        vipInstalled: true,
        trackStatus: 'GOOD',
      }),
      member('backup', {
        state: 'BACKUP',
        virtualIps: ['12.1.1.254/24'],
        vipInstalled: false,
        trackStatus: 'GOOD',
      }),
    ];
    const steps = evaluateHaLiveSteps(members);
    expect(steps.map((s) => s.status)).toEqual(['pass', 'pass', 'pass']);
  });

  it('accepts failover: intent backup is live MASTER', () => {
    const members = [
      member('primary', { state: 'BACKUP', trackStatus: 'GOOD', vipInstalled: false }),
      member('backup', {
        state: 'MASTER',
        virtualIps: ['12.1.1.254/24'],
        vipInstalled: true,
        trackStatus: 'GOOD',
      }),
    ];
    const steps = evaluateHaLiveSteps(members);
    expect(steps.find((s) => s.key === 'role')?.status).toBe('warn');
    expect(steps.find((s) => s.key === 'role')?.message).toMatch(/已发生主备切换/);
    expect(steps.find((s) => s.key === 'role')?.message).toContain(
      '意图备 CE4（vr-b） = MASTER（接管中），意图主 CE3（vr-a） = BACKUP',
    );
    expect(steps.find((s) => s.key === 'vip')?.status).toBe('pass');
    expect(steps.find((s) => s.key === 'vip')?.message).toMatch(/已由 意图备 CE4（vr-b） 接管并挂载/);
    expect(evaluateHaLiveVerdict(members, steps).verdict).toBe('failover_active');
  });

  it('fails split-brain two MASTER', () => {
    const steps = evaluateHaLiveSteps([
      member('primary', { state: 'MASTER', vipInstalled: true, virtualIps: ['12.1.1.254/24'], trackStatus: 'GOOD' }),
      member('backup', { state: 'MASTER', vipInstalled: true, virtualIps: ['12.1.1.254/24'], trackStatus: 'GOOD' }),
    ]);
    expect(steps.find((s) => s.key === 'role')?.status).toBe('fail');
    expect(steps.find((s) => s.key === 'vip')?.status).toBe('fail');
  });

  it('fails track FAULT and missing VIP on MASTER', () => {
    const steps = evaluateHaLiveSteps([
      member('primary', { state: 'MASTER', vipInstalled: false, virtualIps: ['12.1.1.254/24'], trackStatus: 'FAULT' }),
      member('backup', { state: 'BACKUP', vipInstalled: false, trackStatus: 'GOOD' }),
    ]);
    expect(steps.find((s) => s.key === 'track')?.status).toBe('fail');
    expect(steps.find((s) => s.key === 'vip')?.status).toBe('fail');
  });

  it('skips track when neither member reports script Status', () => {
    const steps = evaluateHaLiveSteps([
      member('primary', { state: 'MASTER', vipInstalled: true, virtualIps: ['12.1.1.254/24'] }),
      member('backup', { state: 'BACKUP', vipInstalled: false }),
    ]);
    expect(steps.find((s) => s.key === 'track')?.status).toBe('skip');
  });

  it('rejects single foreign VRID instance instead of false-positive own', () => {
    const snap = snapshotFromVrrpPayload({
      role: 'primary',
      vrUuid: 'vr-a',
      name: 'CE1',
      data: {
        instancesRaw: `
VRRP Instance = 1
  Sync group = 9
  State = MASTER
  Virtual Router ID = 9
    9.1.1.254/24 dev GigabitEthernet0/8/0 scope global set
`,
        groupsRaw: GROUPS_GOOD,
      },
      vrids,
      groupIds,
    });
    expect(snap.instancesReadable).toBe(false);
    expect(snap.state).toBeNull();
    expect(snap.virtualIps).toEqual([]);
    expect(snap.groupsReadable).toBe(true);
    expect(snap.trackStatus).toBe('GOOD');
  });

  it('keeps bare instance only when VRID and Sync group lines are both absent', () => {
    const snap = snapshotFromVrrpPayload({
      role: 'primary',
      vrUuid: 'vr-a',
      name: 'CE1',
      data: {
        instancesRaw: `
VRRP Instance = 1
  State = MASTER
    12.1.1.254/24 dev GigabitEthernet0/8/0 scope global set
`,
        groupsRaw: GROUPS_GOOD,
      },
      vrids,
      groupIds,
    });
    expect(snap.instancesReadable).toBe(true);
    expect(snap.state).toBe('MASTER');
    expect(snap.memberVrids).toEqual([1]);
    expect(snap.virtualIps).toEqual(['12.1.1.254/24']);
  });

  it('keeps instance when Virtual Router ID is missing but Sync group is owned', () => {
    const snap = snapshotFromVrrpPayload({
      role: 'primary',
      vrUuid: 'vr-a',
      name: 'CE1',
      data: {
        instancesRaw: `
VRRP Instance = 1
  Sync group = 1
  State = MASTER
    12.1.1.254/24 dev GigabitEthernet0/8/0 scope global set
`,
        groupsRaw: GROUPS_GOOD,
      },
      vrids,
      groupIds,
    });
    expect(snap.instancesReadable).toBe(true);
    expect(snap.state).toBe('MASTER');
    expect(snap.virtualIps).toEqual(['12.1.1.254/24']);
    expect(snap.vipInstalled).toBe(true);
    expect(snap.memberVrids).toEqual([1]);
  });

  it('fails role/vip as unread instances when groups arrive without instances', () => {
    const snap = snapshotFromVrrpPayload({
      role: 'primary',
      vrUuid: 'vr-a',
      name: 'CE1',
      data: { instancesRaw: '', groupsRaw: GROUPS_GOOD },
      vrids,
      groupIds,
    });
    expect(snap.reachable).toBe(true);
    expect(snap.instancesReadable).toBe(false);
    expect(snap.groupsReadable).toBe(true);
    expect(snap.state).toBeNull();
    expect(snap.trackStatus).toBe('GOOD');
    const steps = evaluateHaLiveSteps([
      snap,
      member('backup', {
        state: 'BACKUP',
        instancesReadable: true,
        virtualIps: ['12.1.1.254/24'],
        trackStatus: 'GOOD',
      }),
    ]);
    expect(steps.find((s) => s.key === 'role')?.status).toBe('fail');
    expect(steps.find((s) => s.key === 'role')?.message).toMatch(/意图主 CE1（vr-a） 未读到 show vrrp instances/);
    expect(steps.find((s) => s.key === 'vip')?.status).toBe('fail');
    expect(steps.find((s) => s.key === 'vip')?.message).toMatch(/意图主 CE1（vr-a） 未读到 show vrrp instances/);
    expect(steps.find((s) => s.key === 'track')?.status).toBe('pass');
  });

  it('marks device without show vrrp as unreachable', () => {
    const snap = snapshotFromVrrpPayload({
      role: 'backup',
      vrUuid: 'vr-b',
      name: 'CE4',
      data: { raw: 'vrrp 1\ntrack gateway 1.1.1.1' },
      vrids,
      groupIds,
    });
    expect(snap.reachable).toBe(false);
    expect(snap.error).toMatch(/do show vrrp/);
  });

  it('still parses when payload carries a soft error plus live show', () => {
    const snap = snapshotFromVrrpPayload({
      role: 'backup',
      vrUuid: 'vr-b',
      name: 'CE4',
      data: { error: 'clish warn', instancesRaw: INSTANCES_BACKUP, groupsRaw: GROUPS_FAULT },
      error: 'clish warn',
      vrids,
      groupIds,
    });
    expect(snap.reachable).toBe(true);
    expect(snap.state).toBe('BACKUP');
    expect(snap.vipInstalled).toBe(false);
    expect(snap.trackStatus).toBe('FAULT');
  });

  it('formats HA member label as name(uuid) without duplicating uuid', () => {
    expect(
      formatHaMemberLabel({ role: 'primary', name: 'vr-CE3', vrUuid: '787870796992049685' }),
    ).toBe('意图主 vr-CE3（787870796992049685）');
    expect(
      formatHaMemberLabel({ role: 'primary', name: null, vrUuid: '787870796992049685' }),
    ).toBe('意图主 787870796992049685');
    expect(
      formatHaMemberLabel({ role: 'primary', name: '', vrUuid: '787870796992049685' }),
    ).toBe('意图主 787870796992049685');
    expect(
      formatHaMemberLabel({
        role: 'primary',
        name: '787870796992049685',
        vrUuid: '787870796992049685',
      }),
    ).toBe('意图主 787870796992049685');
    expect(formatHaMemberLabel({ role: 'backup', name: 'vr-CE4', vrUuid: '' })).toBe('意图备 vr-CE4');
    expect(formatHaMemberLabel(undefined)).toBe('—');
  });

  it('captures vbras_down, groupState=FAULT and concise error when cli.sock refuses connection', () => {
    const snap = snapshotFromVrrpPayload({
      role: 'primary',
      vrUuid: 'vr-ce3',
      name: 'vr-CE3',
      healthStatus: 'OFFLINE',
      data: {
        instancesRaw: [
          "Usage: sed [OPTION]... {script-only-if-no-other-script} [input-file]...",
          "Try 'sed --help' for more information.",
          "clib_socket_init: connect (fd 4, '/run/vbras/cli.sock'): Connection refused",
        ].join('\n'),
        groupsRaw: `
VRRP Sync Group = 1, FAULT
  VRRP member instances = 1
    1
  Using smtp notification = no
`,
      },
      vrids,
      groupIds,
    });
    expect(snap.reachable).toBe(true);
    expect(snap.instancesReadable).toBe(false);
    expect(snap.instancesReason).toBe('vbras_down');
    expect(snap.groupState).toBe('FAULT');
    expect(snap.healthStatus).toBe('OFFLINE');
    expect(snap.instancesError).toMatch(/cli\.sock/);
    expect(snap.instancesError).not.toMatch(/Usage:\s*sed/);
  });

  it('classifies primary vbras_down + FAULT + OFFLINE with backup MASTER as degraded_takeover', () => {
    const members = [
      member('primary', {
        name: 'vr-CE3',
        reachable: true,
        instancesReadable: false,
        instancesReason: 'vbras_down',
        groupState: 'FAULT',
        healthStatus: 'OFFLINE',
        state: null,
        vipInstalled: false,
        anyVipInstalled: false,
        trackStatus: null,
      }),
      member('backup', {
        name: 'vr-CE4',
        reachable: true,
        state: 'MASTER',
        groupState: 'MASTER',
        healthStatus: 'ONLINE',
        virtualIps: ['34.1.1.254/24'],
        vipInstalled: true,
        anyVipInstalled: true,
        trackStatus: null,
      }),
    ];
    const steps = evaluateHaLiveSteps(members);
    expect(steps.find((s) => s.key === 'role')?.status).toBe('warn');
    expect(steps.find((s) => s.key === 'role')?.message).toMatch(/接管为 MASTER/);
    expect(steps.find((s) => s.key === 'track')?.status).toBe('skip');
    expect(steps.find((s) => s.key === 'vip')?.status).toBe('pass');
    expect(steps.find((s) => s.key === 'vip')?.message).toMatch(/接管并挂载 34\.1\.1\.254\/24/);
    const verdict = evaluateHaLiveVerdict(members, steps);
    expect(verdict.verdict).toBe('degraded_takeover');
    expect(verdict.summary).toMatch(/接管（无冗余）/);
    expect(verdict.riskNote).toBeNull();
  });

  it('evaluates track on active backup during degraded_takeover without failing on peer FAULT', () => {
    const goodMembers = [
      member('primary', {
        reachable: true,
        instancesReadable: false,
        instancesReason: 'vbras_down',
        groupState: 'FAULT',
        trackStatus: 'FAULT',
      }),
      member('backup', {
        reachable: true,
        state: 'MASTER',
        virtualIps: ['12.1.1.254/24'],
        vipInstalled: true,
        trackStatus: 'GOOD',
        trackGateway: '12.1.1.1',
      }),
    ];
    const goodSteps = evaluateHaLiveSteps(goodMembers);
    expect(goodSteps.find((s) => s.key === 'track')?.status).toBe('warn');
    expect(evaluateHaLiveVerdict(goodMembers, goodSteps).verdict).toBe('degraded_takeover');

    const badMembers = [
      goodMembers[0]!,
      member('backup', {
        reachable: true,
        state: 'MASTER',
        virtualIps: ['12.1.1.254/24'],
        vipInstalled: true,
        trackStatus: 'FAULT',
        trackGateway: '12.1.1.1',
      }),
    ];
    const badSteps = evaluateHaLiveSteps(badMembers);
    expect(badSteps.find((s) => s.key === 'track')?.status).toBe('fail');
    expect(evaluateHaLiveVerdict(badMembers, badSteps).verdict).toBe('critical');
  });

  it('flags split-brain riskNote when peer is completely unreachable during backup takeover', () => {
    const members = [
      member('primary', {
        reachable: false,
        error: 'ECONNREFUSED',
        instancesReadable: false,
        groupsReadable: false,
        healthStatus: 'OFFLINE',
      }),
      member('backup', {
        reachable: true,
        state: 'MASTER',
        virtualIps: ['12.1.1.254/24'],
        vipInstalled: true,
        trackStatus: 'GOOD',
      }),
    ];
    const steps = evaluateHaLiveSteps(members);
    expect(steps.find((s) => s.key === 'role')?.status).toBe('warn');
    expect(steps.find((s) => s.key === 'vip')?.status).toBe('warn');
    expect(steps.find((s) => s.key === 'vip')?.message).toMatch(/无法排除双挂 VIP \/ 脑裂风险/);
    const verdict = evaluateHaLiveVerdict(members, steps);
    expect(verdict.verdict).toBe('degraded_takeover');
    expect(verdict.riskNote).toMatch(/无法排除双挂 VIP \/ 脑裂风险，请确认对端已停机/);
  });

  it('marks backup down while primary remains MASTER as degraded_takeover solo run', () => {
    const members = [
      member('primary', {
        reachable: true,
        state: 'MASTER',
        virtualIps: ['12.1.1.254/24'],
        vipInstalled: true,
        trackStatus: null,
      }),
      member('backup', {
        reachable: true,
        instancesReadable: false,
        instancesReason: 'vbras_down',
        groupState: 'FAULT',
        healthStatus: 'OFFLINE',
      }),
    ];
    const steps = evaluateHaLiveSteps(members);
    expect(steps.find((s) => s.key === 'role')?.status).toBe('warn');
    expect(steps.find((s) => s.key === 'role')?.message).toMatch(/维持 MASTER（单机运行）/);
    expect(steps.find((s) => s.key === 'vip')?.status).toBe('pass');
    const verdict = evaluateHaLiveVerdict(members, steps);
    expect(verdict.verdict).toBe('degraded_takeover');
    expect(verdict.summary).toMatch(/单机运行/);
    expect(verdict.riskNote).toBeNull();
  });

  it('keeps critical verdict when unread peer has no down evidence or shows stale-agent MASTER', () => {
    const ambiguous = [
      member('primary', {
        reachable: true,
        instancesReadable: false,
        instancesReason: 'unread',
        groupState: 'MASTER',
        healthStatus: 'ONLINE',
      }),
      member('backup', {
        reachable: true,
        state: 'MASTER',
        virtualIps: ['12.1.1.254/24'],
        vipInstalled: true,
        trackStatus: 'GOOD',
      }),
    ];
    const stepsAmbiguous = evaluateHaLiveSteps(ambiguous);
    expect(stepsAmbiguous.find((s) => s.key === 'role')?.status).toBe('fail');
    expect(stepsAmbiguous.find((s) => s.key === 'vip')?.status).toBe('warn');
    expect(evaluateHaLiveVerdict(ambiguous, stepsAmbiguous).verdict).toBe('critical');

    const staleAgentSplit = [
      member('primary', {
        reachable: true,
        instancesReadable: false,
        instancesReason: 'unread',
        groupState: 'MASTER',
        healthStatus: 'OFFLINE',
      }),
      ambiguous[1]!,
    ];
    const stepsStale = evaluateHaLiveSteps(staleAgentSplit);
    expect(stepsStale.find((s) => s.key === 'role')?.status).toBe('fail');
    expect(evaluateHaLiveVerdict(staleAgentSplit, stepsStale).verdict).toBe('critical');
  });

  it('warns on VIP and adds riskNote when unread peer is only evidenced by OFFLINE healthStatus', () => {
    const members = [
      member('primary', {
        reachable: true,
        instancesReadable: false,
        instancesReason: 'unread',
        groupState: 'BACKUP',
        healthStatus: 'OFFLINE',
      }),
      member('backup', {
        reachable: true,
        state: 'MASTER',
        virtualIps: ['12.1.1.254/24'],
        vipInstalled: true,
        trackStatus: null,
      }),
    ];
    const steps = evaluateHaLiveSteps(members);
    expect(steps.find((s) => s.key === 'role')?.status).toBe('warn');
    expect(steps.find((s) => s.key === 'vip')?.status).toBe('warn');
    const verdict = evaluateHaLiveVerdict(members, steps);
    expect(verdict.verdict).toBe('degraded_takeover');
    expect(verdict.riskNote).toBeTruthy();
  });

  it('fails VIP with critical verdict if confirmed-down peer still holds VIP', () => {
    const members = [
      member('primary', {
        reachable: true,
        state: 'FAULT',
        groupState: 'FAULT',
        virtualIps: ['12.1.1.254/24'],
        vipInstalled: false,
        anyVipInstalled: true,
      }),
      member('backup', {
        reachable: true,
        state: 'MASTER',
        virtualIps: ['12.1.1.254/24'],
        vipInstalled: true,
      }),
    ];
    const steps = evaluateHaLiveSteps(members);
    expect(steps.find((s) => s.key === 'vip')?.status).toBe('fail');
    expect(evaluateHaLiveVerdict(members, steps).verdict).toBe('critical');
  });

  it('returns healthy verdict when primary is MASTER with VIP and backup is BACKUP', () => {
    const members = [
      member('primary', {
        state: 'MASTER',
        virtualIps: ['12.1.1.254/24'],
        vipInstalled: true,
        trackStatus: 'GOOD',
      }),
      member('backup', {
        state: 'BACKUP',
        virtualIps: ['12.1.1.254/24'],
        vipInstalled: false,
        trackStatus: 'GOOD',
      }),
    ];
    const steps = evaluateHaLiveSteps(members);
    const verdict = evaluateHaLiveVerdict(members, steps);
    expect(verdict.verdict).toBe('healthy');
    expect(verdict.riskNote).toBeNull();
  });
});
