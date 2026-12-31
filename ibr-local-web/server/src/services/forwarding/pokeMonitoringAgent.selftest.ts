/**
 * 手工回归：npx tsx src/services/forwarding/pokeMonitoringAgent.selftest.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Paths } from '../../vrwizard.js';
import { agentRegistrationFinishPath, pokeMonitoringAgent } from './forwardingExtended.js';

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paas-poke-mon-'));
try {
	const paths = { base: tmp } as Paths;
	const finishPath = agentRegistrationFinishPath(paths);

	// 1. 未注册（.registration_finish 不存在）：跳过发信号
	{
		const killed: number[] = [];
		const ok = pokeMonitoringAgent(paths, {
			listPidsFn: () => [1001, 1002],
			getUptimeSecFn: () => 30,
			killFn: (pid) => {
				killed.push(pid);
			},
		});
		assert(!ok, '未注册时必须返回 false');
		assert(killed.length === 0, '未注册时禁止向 monitoring.agent 发 SIGUSR1');
	}

	// 2. 已注册，混合启动时长（1s / 2s / 5s）：仅向 >= 3s 进程发信号
	fs.mkdirSync(path.dirname(finishPath), { recursive: true });
	fs.writeFileSync(finishPath, '', 'utf8');
	{
		const killed: Array<{ pid: number; sig: NodeJS.Signals }> = [];
		const uptimes: Record<number, number> = { 2001: 1, 2002: 2, 2003: 5 };
		const ok = pokeMonitoringAgent(paths, {
			listPidsFn: () => [2001, 2002, 2003],
			getUptimeSecFn: (pid) => uptimes[pid] ?? null,
			killFn: (pid, sig) => {
				killed.push({ pid, sig });
			},
		});
		assert(ok, '存在运行 >= 3s 的进程时应返回 true');
		assert(killed.length === 1 && killed[0]!.pid === 2003 && killed[0]!.sig === 'SIGUSR1', '仅应向 2003 发 SIGUSR1');
	}

	// 3. 已注册，全部进程刚启动（< 3s）：跳过并返回 false
	{
		const killed: number[] = [];
		const ok = pokeMonitoringAgent(paths, {
			listPidsFn: () => [3001, 3002],
			getUptimeSecFn: () => 2,
			killFn: (pid) => {
				killed.push(pid);
			},
		});
		assert(!ok, '所有进程启动不足 3s 时必须返回 false');
		assert(killed.length === 0, '所有进程启动不足 3s 时禁止发 SIGUSR1');
	}

	// 4. 恢复出厂刚删完 .registration_finish，显式 allowUnregistered=true：仍受 minUptimeSec 保护
	fs.unlinkSync(finishPath);
	{
		const killed: number[] = [];
		const uptimes: Record<number, number> = { 4001: 1, 4002: 12 };
		const ok = pokeMonitoringAgent(paths, {
			allowUnregistered: true,
			listPidsFn: () => [4001, 4002],
			getUptimeSecFn: (pid) => uptimes[pid] ?? null,
			killFn: (pid) => {
				killed.push(pid);
			},
		});
		assert(ok, 'allowUnregistered=true 且存在 >= 3s 进程时应返回 true');
		assert(killed.length === 1 && killed[0] === 4002, 'allowUnregistered=true 时仍应跳过刚启动进程 4001');
	}
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('pokeMonitoringAgent.selftest: ok');
