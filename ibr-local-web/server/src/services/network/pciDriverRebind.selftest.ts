/**
 * 手工回归：npx tsx src/services/network/pciDriverRebind.selftest.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	findVfioHolders,
	isValidPciBdf,
	planPciReturnToOs,
	preferredOsDriverFromRolesHint,
	readPciIommuGroup,
	rebindPciToOsDriver,
	rebindPcisToOs,
	resolveOsTargetDriver,
	sanitizeOsDriverName,
	writeSysTextViaChild,
	type SysfsWriteFn,
} from './pciDriverRebind.js';

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

assert(isValidPciBdf('0000:00:07.0') === true, '合法 BDF');
assert(isValidPciBdf('../tmp/x') === false, 'P0: 拒绝路径穿越 PCI');
assert(isValidPciBdf('0000:00:07.8') === false, 'function 仅 0-7');

assert(sanitizeOsDriverName('virtio-pci') === 'virtio-pci', '合法驱动名');
assert(sanitizeOsDriverName('vfio-pci') === '', 'P0: vfio 不得当目标驱动');
assert(sanitizeOsDriverName('../tmp/x') === '', 'P0: 拒绝路径穿越驱动名');
assert(sanitizeOsDriverName('virtio-pci/bind') === '', 'P0: 拒绝带斜杠驱动名');

assert(resolveOsTargetDriver({ pci: '0000:00:07.0', preferred: 'virtio-pci' }) === 'virtio-pci', 'preferred 优先');
assert(resolveOsTargetDriver({ pci: '0000:00:07.0', preferred: 'vfio-pci', vendorId: '0x1af4' }) === 'virtio-pci', 'vfio preferred 忽略，virtio 厂商回落');
assert(resolveOsTargetDriver({ pci: '0000:00:07.0', preferred: '../../../etc', vendorId: '0x1af4' }) === 'virtio-pci', '非法 preferred 回落 virtio');
assert(resolveOsTargetDriver({ pci: '0000:00:07.0', preferred: '', vendorId: '0x1af4' }) === 'virtio-pci', 'virtio 厂商 → virtio-pci');
assert(resolveOsTargetDriver({ pci: '0000:00:07.0', preferred: '', vendorId: '0x8086' }) === '', '未知厂商无 preferred → 空（禁止空 probe）');

assert(
	preferredOsDriverFromRolesHint(
		{ roles: [{ pci: '0000:00:09.0', os: { driver: 'virtio-pci' } }] },
		'0000:00:09.0',
	) === 'virtio-pci',
	'roles 提示可读',
);
assert(
	preferredOsDriverFromRolesHint(
		{ roles: [{ pci: '0000:00:09.0', os: { driver: 'vfio-pci' } }] },
		'0000:00:09.0',
	) === '',
	'roles 里 vfio 不得当 preferred',
);
assert(
	preferredOsDriverFromRolesHint(
		{ roles: [{ pci: '0000:00:09.0', os: { driver: '../../x' } }] },
		'0000:00:09.0',
	) === '',
	'roles 非法驱动名丢弃',
);

const plan = planPciReturnToOs({ pci: '0000:00:09.0', preferred: 'virtio-pci' });
assert(plan.pci === '0000:00:09.0', 'plan pci');
assert(plan.targetDriver === 'virtio-pci', 'plan target');

const origWarn = console.warn;
console.warn = () => {};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'paas-pci-rebind-'));
try {
	// 1. readPciIommuGroup 校验
	assert(
		readPciIommuGroup('0000:00:07.0', '/sys/bus/pci/devices', () => '../../../kernel/iommu_groups/0') === '0',
		'readPciIommuGroup 应提取组号 0',
	);
	assert(
		readPciIommuGroup('0000:00:07.0', '/sys/bus/pci/devices', () => {
			throw new Error('ENOENT');
		}) === null,
		'无 iommu_group 时返回 null',
	);

	// 2. findVfioHolders：按 iommuGroup 与 null 两种场景过滤
	const procRoot = path.join(tmpRoot, 'proc');
	fs.mkdirSync(path.join(procRoot, '16228', 'fd'), { recursive: true });
	fs.writeFileSync(path.join(procRoot, '16228', 'comm'), 'cloudmap_main\n', 'utf8');
	fs.writeFileSync(path.join(procRoot, '16228', 'fd', '13'), '', 'utf8');
	fs.writeFileSync(path.join(procRoot, '16228', 'fd', '16'), '', 'utf8');
	fs.writeFileSync(path.join(procRoot, '16228', 'fd', '17'), '', 'utf8');
	fs.writeFileSync(path.join(procRoot, '16228', 'fd', '20'), '', 'utf8');

	const fdTargets: Record<string, string> = {
		'13': '/dev/vfio/vfio',
		'16': '/dev/vfio/noiommu-0',
		'17': 'anon_inode:[vfio-device]',
		'20': '/dev/vfio/noiommu-1',
	};
	const fakeReadLink = (p: string): string => {
		const normalized = p.replace(/\\/g, '/');
		if (normalized.endsWith('/iommu_group')) return '../../../kernel/iommu_groups/0';
		const fd = path.posix.basename(normalized);
		if (fd in fdTargets) return fdTargets[fd];
		throw new Error('ENOENT');
	};

	const g0Holders = findVfioHolders({ iommuGroup: '0', procRoot, readLink: fakeReadLink });
	assert(
		Array.isArray(g0Holders) && g0Holders.length === 1 && g0Holders[0].pid === 16228 && g0Holders[0].target === '/dev/vfio/noiommu-0',
		'按组 0 仅匹配 noiommu-0/0，忽略 vfio 容器和 noiommu-1',
	);

	const gAllHolders = findVfioHolders({ iommuGroup: null, procRoot, readLink: fakeReadLink });
	assert(
		Array.isArray(gAllHolders) &&
			gAllHolders.some((h) => h.target === '/dev/vfio/noiommu-1') &&
			gAllHolders.some((h) => h.target === 'anon_inode:[vfio-device]') &&
			!gAllHolders.some((h) => h.target === '/dev/vfio/vfio'),
		'iommuGroup=null 时匹配 noiommu-* 与 anon_inode:[vfio-device]，忽略公共 /dev/vfio/vfio',
	);

	assert(findVfioHolders({ procRoot: path.join(tmpRoot, 'no-proc') }) === null, 'procRoot 不可读返回 null');
	assert(
		findVfioHolders({
			iommuGroup: '0',
			procRoot,
			readLink: () => {
				const err = new Error('permission denied') as NodeJS.ErrnoException;
				err.code = 'EACCES';
				throw err;
			},
		}) === null,
		'fd readlink 遇到 EACCES 时必须 fail-closed 返回 null',
	);

	// 3. rebindPciToOsDriver：vbras 未停 / VFIO 占用 / proc 不可读 均必须拒绝且零写入
	const noopSleep = async () => {};
	const commonMockOpts = {
		platform: 'linux' as const,
		procRoot,
		sysBusPciRoot: '/sys/bus/pci/devices',
		sysBusPciDriversRoot: '/sys/bus/pci/drivers',
		driversProbePath: '/sys/bus/pci/drivers_probe',
		pathExists: () => true,
		readVendor: () => '0x1af4',
		readLink: fakeReadLink,
		sleepMs: noopSleep,
	};

	const writesVbrasBusy: string[] = [];
	const resBusy = await rebindPciToOsDriver({
		...commonMockOpts,
		pci: '0000:00:07.0',
		logs: [],
		readDriver: () => 'vfio-pci',
		checkVbras: () => ({ stopped: false, reason: 'vbras active' }),
		writeSys: async (p) => {
			writesVbrasBusy.push(p);
			return { ok: true };
		},
	});
	assert(resBusy.ok === false && writesVbrasBusy.length === 0, 'vbras 未停不得写入任何 sysfs');

	const writesVfioHeld: string[] = [];
	const logsHeld: string[] = [];
	const resHeld = await rebindPciToOsDriver({
		...commonMockOpts,
		pci: '0000:00:07.0',
		logs: logsHeld,
		readDriver: () => 'vfio-pci',
		checkVbras: () => ({ stopped: true, reason: '' }),
		writeSys: async (p) => {
			writesVfioHeld.push(p);
			return { ok: true };
		},
	});
	assert(resHeld.ok === false && writesVfioHeld.length === 0, 'VFIO 仍被占用时必须拒绝 unbind 且零写入');
	assert(logsHeld.some((l) => l.includes('16228') && l.includes('noiommu-0')), '占用拦截日志应含进程 PID 与句柄');

	const writesProcErr: string[] = [];
	const resProcErr = await rebindPciToOsDriver({
		...commonMockOpts,
		procRoot: path.join(tmpRoot, 'missing-proc'),
		pci: '0000:00:07.0',
		logs: [],
		readDriver: () => 'vfio-pci',
		checkVbras: () => ({ stopped: true, reason: '' }),
		writeSys: async (p) => {
			writesProcErr.push(p);
			return { ok: true };
		},
	});
	assert(resProcErr.ok === false && writesProcErr.length === 0, 'proc 不可读必须 fail-closed 且零写入');

	// 4. 干净场景完整退回 OS：driver_override -> unbind -> bind -> 清除 driver_override
	const procEmpty = path.join(tmpRoot, 'proc-empty');
	fs.mkdirSync(procEmpty, { recursive: true });
	let currentDrv = 'vfio-pci';
	const seq: Array<{ path: string; val: string }> = [];
	const fakeWrite: SysfsWriteFn = async (p, val) => {
		const norm = p.replace(/\\/g, '/');
		seq.push({ path: norm, val });
		if (norm.endsWith('/virtio-pci/bind')) currentDrv = 'virtio-pci';
		return { ok: true };
	};
	const resOk = await rebindPciToOsDriver({
		...commonMockOpts,
		procRoot: procEmpty,
		pci: '0000:00:07.0',
		logs: [],
		readDriver: () => currentDrv,
		checkVbras: () => ({ stopped: true, reason: '' }),
		writeSys: fakeWrite,
	});
	assert(resOk.ok === true && resOk.driverAfter === 'virtio-pci', '无占用时应成功退回 virtio-pci');
	assert(
		seq.length === 4 &&
			seq[0].path.endsWith('/driver_override') &&
			seq[0].val === 'virtio-pci' &&
			seq[1].path.endsWith('/vfio-pci/unbind') &&
			seq[1].val === '0000:00:07.0' &&
			seq[2].path.endsWith('/virtio-pci/bind') &&
			seq[3].path.endsWith('/driver_override') &&
			seq[3].val === '\n',
		`预期 4 步 sysfs 写入序列，实际: ${JSON.stringify(seq)}`,
	);

	// 5. unbind 写入超时：立即失败且不后续调用 bind / drivers_probe
	const seqTimeout: string[] = [];
	const resTimeout = await rebindPciToOsDriver({
		...commonMockOpts,
		procRoot: procEmpty,
		pci: '0000:00:07.0',
		logs: [],
		readDriver: () => 'vfio-pci',
		checkVbras: () => ({ stopped: true, reason: '' }),
		writeSys: async (p) => {
			const norm = p.replace(/\\/g, '/');
			seqTimeout.push(norm);
			if (norm.endsWith('/vfio-pci/unbind')) {
				return { ok: false, timedOut: true, pid: 99999, error: 'timeout' };
			}
			return { ok: true };
		},
	});
	assert(resTimeout.ok === false, 'unbind 超时应返回 ok=false');
	assert(
		seqTimeout.length === 2 && seqTimeout[1].endsWith('/vfio-pci/unbind'),
		`unbind 超时后不得调用 bind/drivers_probe，实际: ${JSON.stringify(seqTimeout)}`,
	);

	// 6. 真实子进程超时测试：writeSysTextViaChild 在超时期满后立刻脱身
	const t0 = Date.now();
	const realTimeout = await writeSysTextViaChild('/tmp/ignored', '0000:00:07.0', 150, {
		command: process.execPath,
		args: ['-e', 'setTimeout(() => {}, 5000)'],
	});
	const elapsed = Date.now() - t0;
	assert(
		realTimeout.ok === false && realTimeout.timedOut === true && elapsed < 1500,
		`真实子进程超时应尽快返回 (elapsed=${elapsed}ms, res=${JSON.stringify(realTimeout)})`,
	);

	// 7. rebindPcisToOs 支持 protectedMgmtPcis 跳过多管理口
	const touched: string[] = [];
	const batchRes = await rebindPcisToOs({
		pcis: ['0000:00:03.0', '0000:00:07.0', '0000:00:09.0'],
		mgmtPci: '0000:00:03.0',
		protectedMgmtPcis: ['0000:00:03.0', '0000:00:09.0'],
		logs: [],
		rebindSingle: async ({ pci }) => {
			touched.push(pci);
			return { ok: true, driverAfter: 'virtio-pci' };
		},
	});
	assert(
		touched.length === 1 && touched[0] === '0000:00:07.0' && batchRes.ok.length === 1,
		'rebindPcisToOs 必须跳过 protectedMgmtPcis 中的所有管理口',
	);

	console.log('pciDriverRebind.selftest: ok');
} finally {
	console.warn = origWarn;
	fs.rmSync(tmpRoot, { recursive: true, force: true });
}
