/**
 * 手工回归：npx tsx src/services/network/nicInitClean.selftest.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isIpv6Cidr } from '../../routes/api/helpers.js';
import { parseVbrasTapInject } from '../../nicRolesSnapshot.js';
import {
	buildFactoryFrrConf,
	clearLastApplyInterfaceIps,
	ensureFrrActive,
	lastApplyHasInterfaceIps,
	parseVtyshInterfaceBlocks,
	resetFrrFactoryBaseline,
	selectFrrVswIpTargets,
	shouldReapplyLastApplyIps,
} from './nicInitClean.js';

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

assert(isIpv6Cidr('2100::100/64') === true, '合法 IPv6 CIDR');
assert(isIpv6Cidr('fd00:1:2:3::1/64') === true, 'ULA IPv6 CIDR');
assert(isIpv6Cidr('10.0.0.1/24') === false, 'IPv4 不是 IPv6 CIDR');
assert(isIpv6Cidr('2100::100/129') === false, '前缀超范围');
assert(isIpv6Cidr('fe80::1/64') === false, '链路本地不可作业务 IPv6');

assert(lastApplyHasInterfaceIps(null) === false, 'null last_apply 不得回填');
assert(lastApplyHasInterfaceIps({}) === false, '空对象不得回填');
assert(lastApplyHasInterfaceIps({ public_gw: '10.1.1.1' }) === false, '仅网关不得回填口地址');
assert(lastApplyHasInterfaceIps({ public_ip: '  ', private_ip: '' }) === false, '空白 CIDR 不得回填');
assert(lastApplyHasInterfaceIps({ public_ip: '10.1.1.100/24' }) === true, 'WAN CIDR 才回填');
assert(lastApplyHasInterfaceIps({ private_ip: '11.1.1.1/24' }) === true, 'LAN CIDR 才回填');
assert(lastApplyHasInterfaceIps({ public_ipv6: '2100::100/64' }) === true, 'WAN IPv6 才回填');
assert(lastApplyHasInterfaceIps({ private_ipv6: '2100::1/64' }) === true, 'LAN IPv6 才回填');
assert(shouldReapplyLastApplyIps({}) === false, '初始化后空 last_apply 禁止 applyNetConfig');
assert(shouldReapplyLastApplyIps({ public_ip: '10.1.1.100/24' }) === true, '用户明确应用过 IP 才允许恢复');

const clearedLogs: string[] = [];
const state: Record<string, unknown> = {
	last_apply: {
		public_ip: '10.1.1.100/24',
		private_ip: '11.1.1.1/24',
		public_ipv6: '2100::100/64',
		private_ipv6: '2100::1/64',
		public_gw: '10.1.1.1',
		keep: 1,
	},
};
clearLastApplyInterfaceIps(state, clearedLogs);
const after = state.last_apply as Record<string, unknown>;
assert(
	after.public_ip === undefined &&
		after.private_ip === undefined &&
		after.public_ipv6 === undefined &&
		after.private_ipv6 === undefined &&
		after.public_gw === undefined,
	'须删 last_apply 口地址',
);
assert(after.keep === 1, '其它 last_apply 字段保留');
assert(shouldReapplyLastApplyIps(state.last_apply) === false, '清 IP 后重启不得再灌');
assert(clearedLogs.some((x) => x.includes('last_apply')), '应记录已清除 last_apply IP');

const tapMap = parseVbrasTapInject(
	[
		'GigabitEthernet0/7/0 -> vsw1',
		'GigabitEthernet0/8/0 -> vsw2',
		'host-vbras1 -> vbras1',
	].join('\n'),
);
assert(tapMap.get('GigabitEthernet0/7/0') === 'vsw1', 'tap-inject 07→vsw1');
assert(tapMap.get('GigabitEthernet0/8/0') === 'vsw2', 'tap-inject 08→vsw2');

const frrText = [
	'interface vsw1',
	' ip address 10.1.1.100/24',
	' ipv6 address 2100::100/64',
	'exit',
	'!',
	'interface vsw2',
	' ip address 11.1.1.1/24',
	'exit',
	'!',
	'router bgp 101',
	' bgp router-id 101.1.1.1',
	'exit',
].join('\n');
const blocks = parseVtyshInterfaceBlocks(frrText);
const vsw1 = blocks.find((b) => b.name === 'vsw1');
const vsw2 = blocks.find((b) => b.name === 'vsw2');
assert(vsw1?.ipv4.includes('10.1.1.100/24') === true && vsw1?.ipv6.includes('2100::100/64') === true, '解析 vsw1 双栈');
assert(vsw2?.ipv4.includes('11.1.1.1/24') === true, '解析 vsw2 IPv4');

const all = selectFrrVswIpTargets(blocks, null);
assert(all.length === 2 && all.every((b) => /^vsw\d+$/.test(b.name)), '初始化须清全部 vsw 口地址');
const onlyAux = selectFrrVswIpTargets(blocks, new Set(['vsw3']));
assert(onlyAux.length === 0, '辅助口映射不到时不得误清 WAN/LAN vsw');

const frrBase = buildFactoryFrrConf('pe1');
assert(frrBase.includes('hostname pe1'), '出厂 FRR 应带 hostname');
assert(frrBase.includes('service integrated-vtysh-config'), '出厂 FRR 应启用 integrated-vtysh');
assert(!/router bgp/i.test(frrBase), '出厂 FRR 不得含 BGP');
assert(!/segment-routing/i.test(frrBase), '出厂 FRR 不得含 SRv6');
assert(!/ip route /i.test(frrBase), '出厂 FRR 不得含业务静路');

// resetFrrFactoryBaseline: startAfterReset=false 不得启动 frr，且必须 stop -> 写空 -> reset-failed
const tmpFrrDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paas-frr-reset-'));
const tmpFrrConf = path.join(tmpFrrDir, 'frr.conf');
try {
	fs.writeFileSync(tmpFrrConf, 'router bgp 65001\n!\n', 'utf8');
	const callsNoStart: string[] = [];
	const logsNoStart: string[] = [];
	const resNoStart = resetFrrFactoryBaseline(logsNoStart, {
		platform: 'linux',
		confPath: tmpFrrConf,
		startAfterReset: false,
		skipFlushVsw: true,
		runCmd: (cmd, args) => {
			callsNoStart.push(`${cmd} ${args.join(' ')}`);
			return '';
		},
	});
	assert(resNoStart.ok === true, 'startAfterReset=false 应返回 ok=true');
	const confAfter = fs.readFileSync(tmpFrrConf, 'utf8');
	assert(!/router bgp 65001/.test(confAfter) && /service integrated-vtysh-config/.test(confAfter), '应写空 frr.conf');
	assert(callsNoStart[0] === 'systemctl stop frr', '应先 stop frr');
	assert(callsNoStart.includes('systemctl reset-failed frr'), '应清除 frr 失败计数');
	assert(!callsNoStart.includes('systemctl start frr'), 'startAfterReset=false 不得调用 systemctl start frr');

	const callsWithStart: string[] = [];
	const logsWithStart: string[] = [];
	const resWithStart = resetFrrFactoryBaseline(logsWithStart, {
		platform: 'linux',
		confPath: tmpFrrConf,
		startAfterReset: true,
		skipFlushVsw: true,
		runCmd: (cmd, args) => {
			callsWithStart.push(`${cmd} ${args.join(' ')}`);
			return '';
		},
	});
	assert(resWithStart.ok === true, 'startAfterReset=true 应返回 ok=true');
	const idxStop = callsWithStart.indexOf('systemctl stop frr');
	const idxReset = callsWithStart.indexOf('systemctl reset-failed frr');
	const idxStart = callsWithStart.indexOf('systemctl start frr');
	assert(idxStop >= 0 && idxReset > idxStop && idxStart > idxReset, 'startAfterReset=true 顺序应为 stop -> reset-failed -> start');
} finally {
	fs.rmSync(tmpFrrDir, { recursive: true, force: true });
}

// ensureFrrActive 场景 1: 直接 active -> 不重启，recovered=false
{
	const calls: string[] = [];
	const logs: string[] = [];
	const res = await ensureFrrActive(logs, {
		platform: 'linux',
		sleepMs: async () => {},
		runCmd: (cmd, args) => {
			calls.push(`${cmd} ${args.join(' ')}`);
			if (args[0] === 'is-active' && args[1] === 'frr') return 'active';
			if (args[0] === 'is-active' && args[1] === 'vbras') return 'active';
			return '';
		},
	});
	assert(res.ok === true && res.recovered === false && res.state === 'active', '场景1: 直接 active 应 ok=true, recovered=false');
	assert(!calls.some((c) => c.includes('start frr')), '场景1: 不应触发 start frr');
}

// ensureFrrActive 场景 2: vbras/frr 处于 activating 随后变 active -> 等待后正常返回，不重复 start
{
	const calls: string[] = [];
	const logs: string[] = [];
	let frrProbe = 0;
	let vbrasProbe = 0;
	const res = await ensureFrrActive(logs, {
		platform: 'linux',
		waitTimeoutMs: 5000,
		pollIntervalMs: 100,
		sleepMs: async () => {},
		runCmd: (cmd, args) => {
			calls.push(`${cmd} ${args.join(' ')}`);
			if (args[0] === 'is-active' && args[1] === 'vbras') {
				vbrasProbe += 1;
				return vbrasProbe <= 2 ? 'activating' : 'active';
			}
			if (args[0] === 'is-active' && args[1] === 'frr') {
				frrProbe += 1;
				if (frrProbe === 1) return 'active';
				if (frrProbe === 2) {
					const err = new Error('activating') as Error & { stdout?: string };
					err.stdout = 'activating\n';
					throw err;
				}
				return 'active';
			}
			return '';
		},
	});
	assert(res.ok === true && res.recovered === false, '场景2: 过渡态完成后应正常返回且不算 recovered');
	assert(vbrasProbe >= 3 && frrProbe >= 3, '场景2: 应轮询等待 vbras/frr 脱离 activating');
	assert(!calls.some((c) => c.includes('start frr')), '场景2: 等待后已 active 不得触发 start frr');
}

// ensureFrrActive 场景 3: frr 处于 failed (start-limit-hit) -> reset-failed + start 自动拉活
{
	const calls: string[] = [];
	const logs: string[] = [];
	let recovered = false;
	const res = await ensureFrrActive(logs, {
		platform: 'linux',
		sleepMs: async () => {},
		runCmd: (cmd, args) => {
			calls.push(`${cmd} ${args.join(' ')}`);
			if (args[0] === 'is-active' && args[1] === 'vbras') return 'active';
			if (args[0] === 'is-active' && args[1] === 'frr') {
				if (recovered) return 'active';
				const err = new Error('failed') as Error & { stdout?: string };
				err.stdout = 'failed\n';
				throw err;
			}
			if (args[0] === 'start' && args[1] === 'frr') {
				recovered = true;
				return '';
			}
			return '';
		},
	});
	assert(res.ok === true && res.recovered === true && res.state === 'active', '场景3: failed 应通过 reset-failed + start 自动恢复');
	const idxReset = calls.indexOf('systemctl reset-failed frr');
	const idxStart = calls.indexOf('systemctl start frr');
	assert(idxReset >= 0 && idxStart > idxReset, '场景3: 必须先 reset-failed 再 start');
}

// ensureFrrActive 场景 4: 兜底拉起仍失败 -> 返回 ok=false 且带清晰错误
{
	const logs: string[] = [];
	const res = await ensureFrrActive(logs, {
		platform: 'linux',
		sleepMs: async () => {},
		runCmd: (_cmd, args) => {
			if (args[0] === 'is-active' && args[1] === 'vbras') return 'active';
			if (args[0] === 'is-active' && args[1] === 'frr') {
				const err = new Error('failed') as Error & { stdout?: string };
				err.stdout = 'failed\n';
				throw err;
			}
			if (args[0] === 'start' && args[1] === 'frr') {
				throw new Error('Job for frr.service failed');
			}
			return '';
		},
	});
	assert(res.ok === false && res.recovered === false && res.state === 'failed', '场景4: 兜底失败必须返回 ok=false');
	assert(Boolean(res.error && res.error.includes('FRR')), '场景4: 必须带清晰 FRR 错误描述');
}

console.log('nicInitClean.selftest: ok');
