/**
 * 手工回归：npx tsx src/vrwizard.vbrasStop.selftest.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	checkVbrasStopped,
	listLiveVbrasPids,
	probeVbrasService,
	stopVbras,
	vbrasRunning,
	type VbrasCmdRunner,
} from './vrwizard.js';

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

const origWarn = console.warn;
console.warn = () => {};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'paas-vbras-stop-'));
try {
	// 1. probeVbrasService：验证调用 systemctl show，不调用 systemctl status
	const showCalls: string[][] = [];
	const okShowRunner: VbrasCmdRunner = (cmd, args) => {
		assert(cmd === 'systemctl', '应调用 systemctl');
		showCalls.push(args);
		if (args[0] === 'show') {
			return 'MainPID=16228\nActiveState=active\nSubState=running\n';
		}
		throw new Error(`unexpected systemctl arg: ${args[0]}`);
	};
	const parsed = probeVbrasService(okShowRunner);
	assert(showCalls[0]?.[0] === 'show', 'probeVbrasService 必须使用 systemctl show');
	assert(parsed.known === true, '合法 show 输出应 known=true');
	assert(parsed.activeState === 'active' && parsed.subState === 'running' && parsed.mainPid === 16228, '应解析 state/pid');
	assert(vbrasRunning(okShowRunner) === true, 'active (running) 应返回 vbrasRunning=true');

	const errShow = probeVbrasService(() => {
		throw new Error('ETIMEDOUT');
	});
	assert(errShow.known === false && errShow.mainPid === -1, 'show 超时/异常必须返回 known=false');
	assert(
		vbrasRunning(() => {
			throw new Error('ETIMEDOUT');
		}) === false,
		'show 超时时 vbrasRunning 返回 false',
	);

	const badShow = probeVbrasService(() => 'SubState=dead\n');
	assert(badShow.known === false, '缺少 ActiveState/MainPID 时应返回 known=false');

	// 2. listLiveVbrasPids：按 argv0 basename 精确识别 /usr/bin/vbras，忽略 prometheus 和僵尸进程
	const procEmpty = path.join(tmpRoot, 'proc-empty');
	fs.mkdirSync(procEmpty, { recursive: true });

	const procMix = path.join(tmpRoot, 'proc-mix');
	const mkProc = (pid: number, argv0: string, comm: string, statState: string) => {
		const dir = path.join(procMix, String(pid));
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'cmdline'), `${argv0}\0-c\0/etc/vbras/startup.conf\0`, 'utf8');
		fs.writeFileSync(path.join(dir, 'comm'), `${comm}\n`, 'utf8');
		fs.writeFileSync(path.join(dir, 'stat'), `${pid} (${comm}) ${statState} 1 1 1 0 -1 0\n`, 'utf8');
	};
	mkProc(1072, '/usr/bin/vbras_prometheus_export', 'vbras_prometheu', 'S');
	mkProc(16228, '/usr/bin/vbras', 'cloudmap_main', 'S');
	mkProc(16229, '/usr/bin/vbras', 'cloudmap_main', 'Z');
	const livePids = listLiveVbrasPids(procMix);
	assert(Array.isArray(livePids) && livePids.length === 1 && livePids[0] === 16228, `期望 [16228], 实际 ${JSON.stringify(livePids)}`);
	assert(listLiveVbrasPids(path.join(tmpRoot, 'proc-missing')) === null, 'procRoot 不存在应返回 null');

	// 3. checkVbrasStopped fail-closed 断言
	const inactiveRunner: VbrasCmdRunner = (_cmd, args) => {
		if (args[0] === 'show') return 'MainPID=0\nActiveState=inactive\nSubState=dead\n';
		return '';
	};
	assert(checkVbrasStopped({ runCmd: inactiveRunner, procRoot: procEmpty }).stopped === true, 'inactive+pid0+无进程 应为 stopped');
	const stillProc = checkVbrasStopped({ runCmd: inactiveRunner, procRoot: procMix });
	assert(stillProc.stopped === false && stillProc.reason.includes('16228'), 'inactive 但 /proc 仍有 vbras 时必须拒绝判定已停');

	// 4. stopVbras 场景测试（noop sleep）
	const noopSleep = () => {};

	// 4a. 已停止 -> 不触发 systemctl stop，changed=false
	let stopCalled = 0;
	const rAlready = stopVbras({
		platform: 'linux',
		procRoot: procEmpty,
		sleepMs: noopSleep,
		runCmd: (_cmd, args) => {
			if (args[0] === 'stop') {
				stopCalled++;
				return '';
			}
			return 'MainPID=0\nActiveState=inactive\nSubState=dead\n';
		},
	});
	assert(rAlready.ok === true && rAlready.changed === false && stopCalled === 0, '已停止不应触发 stop');

	// 4b. active -> 调用 stop -> 变为 inactive+0 -> ok=true, changed=true
	let isStopped = false;
	let stopCalls4b = 0;
	const rNormal = stopVbras({
		platform: 'linux',
		procRoot: procEmpty,
		sleepMs: noopSleep,
		runCmd: (_cmd, args) => {
			if (args[0] === 'stop') {
				stopCalls4b++;
				isStopped = true;
				return '';
			}
			return isStopped
				? 'MainPID=0\nActiveState=inactive\nSubState=dead\n'
				: 'MainPID=16228\nActiveState=active\nSubState=running\n';
		},
	});
	assert(rNormal.ok === true && rNormal.changed === true && stopCalls4b === 1, '正常停止应返回 ok+changed');

	// 4c. 初始 probe 抛出 ETIMEDOUT -> 仍必须调用 systemctl stop -> 后续 probe 为 inactive+0 -> ok=true
	let phase4c = 0;
	let stopCalls4c = 0;
	const rTimeoutRecover = stopVbras({
		platform: 'linux',
		procRoot: procEmpty,
		sleepMs: noopSleep,
		runCmd: (_cmd, args) => {
			if (args[0] === 'stop') {
				stopCalls4c++;
				phase4c = 1;
				return '';
			}
			if (phase4c === 0) throw new Error('ETIMEDOUT');
			return 'MainPID=0\nActiveState=inactive\nSubState=dead\n';
		},
	});
	assert(stopCalls4c === 1 && rTimeoutRecover.ok === true && rTimeoutRecover.changed === true, '首次 probe 超时必须继续执行 stop 并在确认后成功');

	// 4d. stop 前后 probe 都超时 -> 必须 fail-closed 返回 ok=false
	let stopCalls4d = 0;
	const rAllTimeout = stopVbras({
		platform: 'linux',
		procRoot: procEmpty,
		verifyTimeoutMs: 50,
		pollIntervalMs: 25,
		sleepMs: noopSleep,
		runCmd: (_cmd, args) => {
			if (args[0] === 'stop') {
				stopCalls4d++;
				return '';
			}
			throw new Error('ETIMEDOUT');
		},
	});
	assert(stopCalls4d === 1 && rAllTimeout.ok === false && rAllTimeout.changed === false, '探测持续失败必须返回 ok=false');

	// 4e. 卡在 activating / deactivating / MainPID!=0 -> 必须 fail-closed
	for (const stuckOut of [
		'MainPID=0\nActiveState=activating\nSubState=start-post\n',
		'MainPID=0\nActiveState=deactivating\nSubState=stop\n',
		'MainPID=16228\nActiveState=inactive\nSubState=dead\n',
	]) {
		let stopCalls4e = 0;
		const rStuck = stopVbras({
			platform: 'linux',
			procRoot: procEmpty,
			verifyTimeoutMs: 50,
			pollIntervalMs: 25,
			sleepMs: noopSleep,
			runCmd: (_cmd, args) => {
				if (args[0] === 'stop') {
					stopCalls4e++;
					return '';
				}
				return stuckOut;
			},
		});
		assert(stopCalls4e === 1 && rStuck.ok === false, `过渡态或 MainPID!=0 应 fail-closed: ${stuckOut.trim()}`);
	}

	// 4f. unit inactive+0 但 /proc 仍有存活 vbras PID -> ok=false 且含 PID
	const rProcAlive = stopVbras({
		platform: 'linux',
		procRoot: procMix,
		verifyTimeoutMs: 50,
		pollIntervalMs: 25,
		sleepMs: noopSleep,
		runCmd: (_cmd, args) => {
			if (args[0] === 'stop') return '';
			return 'MainPID=0\nActiveState=inactive\nSubState=dead\n';
		},
	});
	assert(rProcAlive.ok === false && rProcAlive.message.includes('16228'), '残留 vbras 进程时必须返回 ok=false 并附带 PID');

	// 4g. systemctl stop 本身超时：后续确认已停 -> ok=true；后续仍 active -> ok=false
	const rStopErrOk = stopVbras({
		platform: 'linux',
		procRoot: procEmpty,
		sleepMs: noopSleep,
		runCmd: (() => {
			let calls = 0;
			return (_cmd, args) => {
				if (args[0] === 'stop') throw new Error('stop ETIMEDOUT');
				calls++;
				return calls === 1
					? 'MainPID=16228\nActiveState=active\nSubState=running\n'
					: 'MainPID=0\nActiveState=inactive\nSubState=dead\n';
			};
		})(),
	});
	assert(rStopErrOk.ok === true && rStopErrOk.changed === true, 'stop 命令超时但后续确认已停应 ok=true');

	const rStopErrFail = stopVbras({
		platform: 'linux',
		procRoot: procEmpty,
		verifyTimeoutMs: 50,
		pollIntervalMs: 25,
		sleepMs: noopSleep,
		runCmd: (_cmd, args) => {
			if (args[0] === 'stop') throw new Error('stop ETIMEDOUT');
			return 'MainPID=16228\nActiveState=active\nSubState=running\n';
		},
	});
	assert(rStopErrFail.ok === false && rStopErrFail.message.includes('stop ETIMEDOUT'), 'stop 超时且仍 active 应 ok=false');

	// 4h. win32 平台直接跳过
	const rWin = stopVbras({ platform: 'win32' });
	assert(rWin.ok === true && rWin.changed === false, 'win32 应直接跳过');

	console.log('vrwizard.vbrasStop.selftest: ok');
} finally {
	console.warn = origWarn;
	fs.rmSync(tmpRoot, { recursive: true, force: true });
}
