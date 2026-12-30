/**
 * P2：将 PCI 从 vfio-pci 退回内核网卡驱动（真退回 OS）。
 * 须在 vbras 已停止后调用；禁止碰管理口。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { normalizePciId, readPciDriver } from './nicIdentity.js';
import { checkVbrasStopped, type VbrasStoppedCheck } from '../../vrwizard.js';

const VIRTIO_VENDOR = '0x1af4';
const VFIO = 'vfio-pci';
const PCI_BDF_RE = /^[0-9a-fA-F]{4}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\.[0-7]$/;
const OS_DRIVER_RE = /^[A-Za-z0-9_-]{1,64}$/;

function exists(p: string): boolean {
	try {
		return fs.existsSync(p);
	} catch {
		return false;
	}
}

function readSysText(p: string): string {
	try {
		if (!exists(p)) return '';
		return fs.readFileSync(p, 'utf8').trim();
	} catch {
		return '';
	}
}

export function isValidPciBdf(pci: string): boolean {
	return PCI_BDF_RE.test(normalizePciId(pci));
}

/** 只允许内核驱动名；拒绝 vfio、路径穿越。 */
export function sanitizeOsDriverName(raw: string | null | undefined): string {
	const s = typeof raw === 'string' ? raw.trim() : '';
	if (!s || s.toLowerCase() === VFIO) return '';
	if (!OS_DRIVER_RE.test(s)) return '';
	return s;
}

export function readPciVendorId(pci: string): string {
	const p = normalizePciId(pci);
	if (!p || !isValidPciBdf(p) || process.platform === 'win32') return '';
	return readSysText(path.posix.join('/sys/bus/pci/devices', p, 'vendor')).toLowerCase();
}

/** 从 nic_roles 行提取非 vfio 的 os.driver 提示。 */
export function preferredOsDriverFromRolesHint(rolesConf: unknown, pci: string): string {
	const target = normalizePciId(pci);
	if (!target || !rolesConf || typeof rolesConf !== 'object') return '';
	const roles = Array.isArray((rolesConf as { roles?: unknown }).roles)
		? ((rolesConf as { roles: unknown[] }).roles as Record<string, unknown>[])
		: [];
	for (const r of roles) {
		if (!r || typeof r !== 'object') continue;
		if (normalizePciId(r.pci) !== target) continue;
		const os = r.os && typeof r.os === 'object' ? (r.os as Record<string, unknown>) : null;
		return sanitizeOsDriverName(typeof os?.driver === 'string' ? os.driver : '');
	}
	return '';
}

/**
 * 选定退回 OS 的目标驱动：
 * 1) 显式 preferred（快照 os.driver，已消毒）
 * 2) virtio 设备 → virtio-pci
 * 3) 空串 = 无法安全 probe（禁止空 override + drivers_probe，否则 vfio 会抢回）
 */
export function resolveOsTargetDriver(params: {
	pci: string;
	preferred?: string | null;
	vendorId?: string | null;
}): string {
	const pref = sanitizeOsDriverName(params.preferred);
	if (pref) return pref;
	const vendor = (params.vendorId ?? readPciVendorId(params.pci)).toLowerCase();
	if (vendor === VIRTIO_VENDOR || vendor === '1af4') return 'virtio-pci';
	return '';
}

export type RebindPlan = {
	pci: string;
	currentDriver: string;
	targetDriver: string;
	alreadyOs: boolean;
	needsUnbindVfio: boolean;
};

export function planPciReturnToOs(params: {
	pci: string;
	preferred?: string | null;
}): RebindPlan {
	const pci = normalizePciId(params.pci);
	const currentDriver = isValidPciBdf(pci) ? readPciDriver(pci) : '';
	const targetDriver = resolveOsTargetDriver({
		pci,
		preferred: params.preferred,
		vendorId: isValidPciBdf(pci) ? readPciVendorId(pci) : '',
	});
	const cur = currentDriver.toLowerCase();
	const alreadyOs = Boolean(cur && cur !== VFIO);
	return {
		pci,
		currentDriver,
		targetDriver,
		alreadyOs,
		needsUnbindVfio: cur === VFIO,
	};
}

export type ReadLinkFn = (p: string) => string;

export type VfioHolder = {
	pid: number;
	comm: string;
	target: string;
};

export type SysfsWriteResult = {
	ok: boolean;
	timedOut?: boolean;
	pid?: number;
	error?: string;
};

export type SysfsWriteFn = (filePath: string, value: string, timeoutMs: number) => Promise<SysfsWriteResult>;

const DEFAULT_SYSFS_WRITE_TIMEOUT_MS = 10_000;

const defaultSleepAsync = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 读取 PCI 设备关联的 iommu_group 编号；未接入 VFIO / 无分组返回 null。 */
export function readPciIommuGroup(
	pci: string,
	sysBusPciRoot = '/sys/bus/pci/devices',
	readLink: ReadLinkFn = fs.readlinkSync,
): string | null {
	try {
		const raw = readLink(path.join(sysBusPciRoot, pci, 'iommu_group'));
		const normalized = String(raw || '').replace(/\\/g, '/').replace(/\/+$/, '');
		const base = path.posix.basename(normalized);
		return base || null;
	} catch {
		return null;
	}
}

/**
 * 扫描 /proc/<pid>/fd 中仍占用 VFIO 设备的进程。
 * /proc 不可读时返回 null（fail-closed，上层应拒绝 unbind）。
 */
export function findVfioHolders(opts?: {
	iommuGroup?: string | null;
	procRoot?: string;
	readLink?: ReadLinkFn;
}): VfioHolder[] | null {
	const procRoot = opts?.procRoot ?? '/proc';
	const readLink = opts?.readLink ?? fs.readlinkSync;
	const group = opts?.iommuGroup ? String(opts.iommuGroup).trim() : '';

	let pidEntries: string[];
	try {
		pidEntries = fs.readdirSync(procRoot);
	} catch {
		return null;
	}

	const holders: VfioHolder[] = [];
	const seen = new Set<string>();
	for (const pidStr of pidEntries) {
		if (!/^\d+$/.test(pidStr)) continue;
		const pid = Number(pidStr);
		const fdDir = path.join(procRoot, pidStr, 'fd');
		let fdEntries: string[];
		try {
			fdEntries = fs.readdirSync(fdDir);
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			if (code === 'EACCES' || code === 'EPERM') return null;
			continue;
		}
		let comm: string | null = null;
		const readComm = (): string => {
			if (comm !== null) return comm;
			try {
				comm = fs.readFileSync(path.join(procRoot, pidStr, 'comm'), 'utf8').trim();
			} catch {
				comm = '';
			}
			return comm;
		};

		for (const fd of fdEntries) {
			let rawTarget: string;
			try {
				rawTarget = readLink(path.join(fdDir, fd));
			} catch (e) {
				const code = (e as NodeJS.ErrnoException)?.code;
				if (code === 'EACCES' || code === 'EPERM') return null;
				continue;
			}
			const target = String(rawTarget || '')
				.replace(/\\/g, '/')
				.replace(/\s+\(deleted\)$/, '');
			const matched = group
				? target === `/dev/vfio/${group}` || target === `/dev/vfio/noiommu-${group}`
				: /^\/dev\/vfio\/(noiommu-)?\d+$/.test(target) || target === 'anon_inode:[vfio-device]';
			if (!matched) continue;

			const key = `${pid}:${target}`;
			if (seen.has(key)) continue;
			seen.add(key);
			holders.push({ pid, comm: readComm(), target });
		}
	}

	holders.sort((a, b) => a.pid - b.pid);
	return holders;
}

/**
 * 通过独立子进程写入 sysfs 文件并带硬超时：若内核（如 vfio-pci/unbind）阻塞在 D 态，
 * 主线程可在超时后立刻脱身并返回 timedOut=true，避免拖死 3000 端口事件循环。
 */
export async function writeSysTextViaChild(
	filePath: string,
	value: string,
	timeoutMs = DEFAULT_SYSFS_WRITE_TIMEOUT_MS,
	spawnOverride?: { command: string; args: string[] },
): Promise<SysfsWriteResult> {
	const body = value.endsWith('\n') ? value : `${value}\n`;
	const cmd = spawnOverride ? spawnOverride.command : '/bin/sh';
	const args = spawnOverride ? spawnOverride.args : ['-c', 'printf "%s" "$1" > "$2"', '_', body, filePath];
	return await new Promise<SysfsWriteResult>((resolve) => {
		let settled = false;
		let stderr = '';
		const ch = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			try {
				ch.stderr?.destroy();
			} catch {
				/* ignore */
			}
			try {
				ch.kill('SIGTERM');
			} catch {
				/* ignore */
			}
			try {
				ch.kill('SIGKILL');
			} catch {
				/* ignore */
			}
			ch.unref();
			resolve({
				ok: false,
				timedOut: true,
				pid: ch.pid,
				error: `写入 ${filePath} 超时 (${timeoutMs}ms，子进程 pid=${ch.pid ?? '-'} 可能阻塞在内核 D 态)`,
			});
		}, timeoutMs);

		ch.stderr?.on('error', () => {});
		ch.stderr?.on('data', (chunk) => {
			if (stderr.length < 2048) stderr += chunk.toString('utf8');
		});
		ch.on('error', (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ ok: false, pid: ch.pid, error: err.message });
		});
		ch.on('close', (code, signal) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (code === 0) {
				resolve({ ok: true, pid: ch.pid });
				return;
			}
			const detail = stderr.trim() || (signal ? `signal ${signal}` : `exit ${code}`);
			resolve({ ok: false, pid: ch.pid, error: detail });
		});
	});
}

export type RebindPciDriverOptions = {
	pci: string;
	preferred?: string | null;
	logs: string[];
	platform?: NodeJS.Platform;
	procRoot?: string;
	sysBusPciRoot?: string;
	sysBusPciDriversRoot?: string;
	driversProbePath?: string;
	readLink?: ReadLinkFn;
	pathExists?: (p: string) => boolean;
	readDriver?: (pci: string) => string;
	readVendor?: (pci: string) => string;
	checkVbras?: () => Pick<VbrasStoppedCheck, 'stopped' | 'reason'>;
	writeSys?: SysfsWriteFn;
	writeTimeoutMs?: number;
	sleepMs?: (ms: number) => Promise<void>;
};

/**
 * 将单块 PCI 退回内核驱动。在 unbind vfio-pci 前强制核验 vbras 已停止且无 VFIO 占用，
 * 并通过子进程异步写入 sysfs 防止内核阻塞拖死主线程。
 */
export async function rebindPciToOsDriver(
	params: RebindPciDriverOptions,
): Promise<{ ok: boolean; driverAfter: string }> {
	const pci = normalizePciId(params.pci);
	const logs = params.logs;
	const platform = params.platform ?? process.platform;
	const procRoot = params.procRoot ?? '/proc';
	const sysBusPciRoot = params.sysBusPciRoot ?? '/sys/bus/pci/devices';
	const sysBusPciDriversRoot = params.sysBusPciDriversRoot ?? '/sys/bus/pci/drivers';
	const driversProbePath = params.driversProbePath ?? '/sys/bus/pci/drivers_probe';
	const readLink = params.readLink ?? fs.readlinkSync;
	const pathExists = params.pathExists ?? exists;
	const readDriverFn = params.readDriver ?? readPciDriver;
	const readVendorFn = params.readVendor ?? readPciVendorId;
	const checkVbrasFn = params.checkVbras ?? (() => checkVbrasStopped({ procRoot }));
	const writeSys = params.writeSys ?? ((p, val, ms) => writeSysTextViaChild(p, val, ms));
	const writeTimeoutMs = params.writeTimeoutMs ?? DEFAULT_SYSFS_WRITE_TIMEOUT_MS;
	const sleepFn = params.sleepMs ?? defaultSleepAsync;

	if (!pci || !isValidPciBdf(pci)) {
		logs.push(`错误: 非法 PCI BDF: ${params.pci || '(空)'}`);
		return { ok: false, driverAfter: '' };
	}
	if (platform === 'win32') {
		logs.push(`Windows 跳过 PCI rebind: ${pci}`);
		return { ok: true, driverAfter: readDriverFn(pci) };
	}

	const currentDriver = readDriverFn(pci);
	const vendorId = readVendorFn(pci);
	const targetDriver = resolveOsTargetDriver({
		pci,
		preferred: params.preferred,
		vendorId,
	});
	const cur = currentDriver.toLowerCase();
	const alreadyOs = Boolean(cur && cur !== VFIO);
	const needsUnbindVfio = cur === VFIO;

	logs.push(
		`退回 OS 计划 ${pci}: current=${currentDriver || '-'} target=${targetDriver || '(none)'} already_os=${alreadyOs}`,
	);
	if (alreadyOs) {
		logs.push(`已在内核驱动 ${currentDriver}，跳过 rebind`);
		return { ok: true, driverAfter: currentDriver };
	}

	if (!targetDriver) {
		logs.push(`错误: ${pci} 无法解析内核目标驱动，拒绝 unbind（空 override + probe 会被 vfio 抢回）`);
		return { ok: false, driverAfter: currentDriver };
	}

	const devDir = path.posix.join(sysBusPciRoot, pci);
	if (!pathExists(devDir)) {
		logs.push(`错误: 无 sysfs 设备 ${devDir}`);
		return { ok: false, driverAfter: '' };
	}

	if (needsUnbindVfio) {
		const vbrasState = checkVbrasFn();
		if (!vbrasState.stopped) {
			const msg = `错误: ${pci} 拒绝从 ${VFIO} unbind：${vbrasState.reason}`;
			logs.push(msg);
			console.warn(`[pciDriverRebind] ${msg}`);
			return { ok: false, driverAfter: currentDriver };
		}

		const iommuGroup = readPciIommuGroup(pci, sysBusPciRoot, readLink);
		const holders = findVfioHolders({ iommuGroup, procRoot, readLink });
		if (holders === null) {
			const msg = `错误: ${pci} 无法扫描 /proc 确认 VFIO 设备占用，拒绝从 ${VFIO} unbind`;
			logs.push(msg);
			console.warn(`[pciDriverRebind] ${msg}`);
			return { ok: false, driverAfter: currentDriver };
		}
		if (holders.length > 0) {
			const holderDesc = holders.map((h) => `pid=${h.pid}(${h.comm || '?'})->${h.target}`).join(', ');
			const msg = `错误: ${pci} 仍被进程占用 VFIO 设备 (${holderDesc})，拒绝 unbind 以防内核阻塞`;
			logs.push(msg);
			console.warn(`[pciDriverRebind] ${msg}`);
			return { ok: false, driverAfter: currentDriver };
		}
	}

	try {
		const overridePath = path.posix.join(sysBusPciRoot, pci, 'driver_override');
		if (pathExists(overridePath)) {
			const overrideRes = await writeSys(overridePath, targetDriver, writeTimeoutMs);
			if (!overrideRes.ok) {
				const msg = `错误: 设置 driver_override 失败 (${pci}): ${overrideRes.error || 'unknown'}`;
				logs.push(msg);
				console.warn(`[pciDriverRebind] ${msg}`);
				return { ok: false, driverAfter: readDriverFn(pci) };
			}
			logs.push(`已设 driver_override=${targetDriver}（阻止 vfio 再抢）`);
		}

		if (needsUnbindVfio) {
			const unbind = path.posix.join(sysBusPciDriversRoot, VFIO, 'unbind');
			if (!pathExists(unbind)) {
				logs.push(`错误: 无 ${unbind}`);
				return { ok: false, driverAfter: readDriverFn(pci) };
			}
			const unbindRes = await writeSys(unbind, pci, writeTimeoutMs);
			if (!unbindRes.ok) {
				const msg = `错误: 从 ${VFIO} unbind 失败 (${pci}): ${unbindRes.error || 'unknown'}`;
				logs.push(msg);
				console.warn(`[pciDriverRebind] ${msg}`);
				return { ok: false, driverAfter: readDriverFn(pci) };
			}
			logs.push(`已从 ${VFIO} unbind: ${pci}`);
			await sleepFn(200);
		}

		const bind = path.posix.join(sysBusPciDriversRoot, targetDriver, 'bind');
		if (pathExists(bind)) {
			const bindRes = await writeSys(bind, pci, writeTimeoutMs);
			if (bindRes.ok) {
				logs.push(`已 bind ${targetDriver}: ${pci}`);
			} else if (bindRes.timedOut) {
				const msg = `bind ${targetDriver} 超时 (${pci}): ${bindRes.error || 'timeout'}`;
				logs.push(`警告: ${msg}`);
				console.warn(`[pciDriverRebind] ${msg}`);
				return { ok: false, driverAfter: readDriverFn(pci) };
			} else {
				logs.push(`bind ${targetDriver} 提示: ${bindRes.error || 'unknown'}`);
			}
		}

		if (pathExists(driversProbePath) && readDriverFn(pci).toLowerCase() !== targetDriver.toLowerCase()) {
			const probeRes = await writeSys(driversProbePath, pci, writeTimeoutMs);
			if (probeRes.ok) {
				logs.push(`已触发 drivers_probe: ${pci}`);
			} else if (probeRes.timedOut) {
				const msg = `drivers_probe 超时 (${pci}): ${probeRes.error || 'timeout'}`;
				logs.push(`警告: ${msg}`);
				console.warn(`[pciDriverRebind] ${msg}`);
				return { ok: false, driverAfter: readDriverFn(pci) };
			} else {
				logs.push(`drivers_probe 提示: ${probeRes.error || 'unknown'}`);
			}
		}

		await sleepFn(400);
		const after = readDriverFn(pci);
		const ok = Boolean(after && after.toLowerCase() !== VFIO);
		if (ok && pathExists(overridePath)) {
			const clearRes = await writeSys(overridePath, '\n', writeTimeoutMs);
			if (clearRes.ok) {
				logs.push('已清除 driver_override，便于日后 vfio 再接管');
			} else {
				logs.push(`清除 driver_override 提示: ${clearRes.error || 'unknown'}`);
			}
		}
		logs.push(ok ? `退回 OS 成功: ${pci} → ${after}` : `警告: ${pci} rebind 后仍为 ${after || '(无驱动)'}`);
		return { ok, driverAfter: after };
	} catch (e) {
		logs.push(`退回 OS 失败 ${pci}: ${e instanceof Error ? e.message : String(e)}`);
		return { ok: false, driverAfter: readDriverFn(pci) };
	}
}

/** 批量退回；跳过 mgmt 与受保护管理口集合。返回失败 PCI 列表。 */
export async function rebindPcisToOs(params: {
	pcis: string[];
	mgmtPci?: string | null;
	protectedMgmtPcis?: Iterable<string> | null;
	rolesConf?: unknown;
	logs: string[];
	rebindSingle?: typeof rebindPciToOsDriver;
}): Promise<{ failed: string[]; ok: string[] }> {
	const protectedSet = new Set<string>();
	const mgmt = normalizePciId(params.mgmtPci);
	if (mgmt) protectedSet.add(mgmt);
	for (const p of params.protectedMgmtPcis ?? []) {
		const norm = normalizePciId(p);
		if (norm) protectedSet.add(norm);
	}
	const rebindSingle = params.rebindSingle ?? rebindPciToOsDriver;
	const ok: string[] = [];
	const failed: string[] = [];
	for (const raw of params.pcis) {
		const pci = normalizePciId(raw);
		if (!pci || protectedSet.has(pci)) continue;
		const preferred = preferredOsDriverFromRolesHint(params.rolesConf, pci);
		const res = await rebindSingle({ pci, preferred, logs: params.logs });
		if (res.ok) ok.push(pci);
		else failed.push(pci);
	}
	return { failed, ok };
}
