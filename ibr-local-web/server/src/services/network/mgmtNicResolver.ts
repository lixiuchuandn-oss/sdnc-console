/**
 * 管理口保护集与控制面路由探测（M1/M2 核心，兼容单口合一与双口分离）：
 * - 访问口 `mgmt_pci` 由首次 HTTP 会话 TCP 本端目的地址标定（写死一次）；
 * - 控制面出口 `control_plane_pci` 跟随去往 SDN Console / CSMCTL 的内核路由实时解析；
 * - 支持纯 sysfs bridge / bond / VLAN 向下递归追溯物理以太网 PCI（仅 os_resident）。
 */
import { execFile } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { readSdncConsoleBase, readSdncCsmctlAddress } from '../../lib/sdncServiceConfig.js';
import { loadState, resolveMgmtRoutesConfPath, saveState, type JsonObject, type Paths, type PciNic } from '../../vrwizard.js';
import { defaultMgmtPciFromOs, normalizePciId, readPciDriver } from './nicIdentity.js';

export type MgmtNicProbeDeps = {
	platform?: NodeJS.Platform;
	sysClassNetRoot?: string;
	existsSync?: (p: string) => boolean;
	readdirSync?: (p: string) => string[];
	realpathSync?: (p: string) => string;
	readPciDriver?: (pci: string) => string;
	networkInterfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
	dnsLookup?: (host: string, opts: { family: number }) => Promise<{ address: string; family: number }>;
	execFileAsync?: (file: string, args: string[], opts: { timeout: number }) => Promise<{ stdout: string; stderr: string }>;
	sdncConsoleBase?: string | null;
	sdncCsmctlAddress?: string | null;
	timeoutMs?: number;
	warn?: (msg: string) => void;
};

export type RouteProbeHit = {
	target: string;
	resolvedIp: string | null;
	dev: string | null;
	src: string;
	pcis: string[];
	ok: boolean;
};

export type ControlPlaneRoutesResult = {
	hasConfiguredTarget: boolean;
	sdnc: RouteProbeHit | null;
	csmctl: RouteProbeHit | null;
	primaryPci: string | null;
	controlPlanePcis: string[];
	primarySrcIpv4: string;
};

export type LocalAddressResolveResult = {
	ip: string;
	isLoopback: boolean;
	ifnames: string[];
	pcis: string[];
};

export type MgmtProtectionContext = {
	/** 持久化在 state.mgmt_pci 的运维访问口（非持久化时可为 null）。 */
	mgmtPci: string | null;
	/** state.mgmt_pci 是否已正式写盘锁定（未初始化前为 false，仅会话预览；点击执行初始化应用后为 true）。 */
	mgmtPciLocked: boolean;
	/** 界面展示/本次会话识别的主访问管理口（已锁取 state.mgmt_pci，未锁且有 HTTP 会话取 requestLocal，回环/无会话为 null）。 */
	sessionMgmtPci: string | null;
	/** 当前生效的访问口物理 PCI 集合（已锁取 mgmtPcis，未锁取 requestLocal.pcis）。 */
	effectiveAccessPcis: string[];
	/** 与访问口绑定的全部物理 OS PCI（如 bond/bridge 下多物理从口）。 */
	mgmtPcis: string[];
	/** 本次探测是否首次填充了 state.mgmt_pci。 */
	mgmtPciFilled: boolean;
	/** 运行时生效的主管理口（含非会话兜底），供内部显示或回退使用，不得借此逆向写盘。 */
	effectiveMgmtPci: string | null;
	/** 与 mgmtPci 分离的控制器互通出口 PCI（未分离或未配置时为 null）。 */
	controlPlanePci: string | null;
	/** 本次探测是否更新或清理了 state.control_plane_pci。 */
	controlPlanePciChanged: boolean;
	/** 去往 SDN Console / CSMCTL 命中的控制面物理 PCI 列表（仅 os_resident）。 */
	controlPlanePcis: string[];
	/** `mgmt_routes.json` 托管管理路由所关联的 OS 物理 PCI 列表（仅 os_resident）。 */
	mgmtRoutePcis: string[];
	/** 当前 HTTP 请求落盘对应的物理 PCI 列表。 */
	requestLocalOsPcis: string[];
	/** 最终受保护 OS 管理口集合（初始化、DHCP、扩容、删除、出厂共用）。 */
	protectedMgmtPcis: string[];
	/** 是否处于「PaaS 访问口 != 控制器互通口」的双管理口分离态。 */
	isSeparated: boolean;
	/** 无可用持久化访问口且无有效请求地址时，是否使用了运行时兜底。 */
	usedRuntimeFallback: boolean;
	/** resolveMgmtProtectionContext 是否修改了 state.mgmt_pci 或 state.control_plane_pci。 */
	stateChanged: boolean;
	/** 控制面路由探测详情（供 statusRoute / managementIpReporter 复用，避免重复子进程）。 */
	controlPlaneRoutes: ControlPlaneRoutesResult;
	/** 请求本端地址解析详情。 */
	requestLocal: LocalAddressResolveResult;
};

const DEFAULT_PROBE_TIMEOUT_MS = 1500;
const SYSFS_MAX_HOPS = 64;
const RUNTIME_FALLBACK_WARN_INTERVAL_MS = 60_000;
const PCI_BDF_GLOBAL_RE = /[0-9a-fA-F]{4}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\.[0-7]/g;

let lastRuntimeFallbackWarnMs = 0;

function joinFsPath(root: string, ...parts: string[]): string {
	return root.startsWith('/') ? path.posix.join(root, ...parts) : path.join(root, ...parts);
}

function defaultExecFileAsync(
	file: string,
	args: string[],
	opts: { timeout: number },
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		execFile(
			file,
			args,
			{ encoding: 'utf8', timeout: opts.timeout, maxBuffer: 256 * 1024 },
			(err, stdout, stderr) => {
				if (err) {
					reject(err);
					return;
				}
				resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
			},
		);
	});
}

function defaultDnsLookup(host: string, opts: { family: number }): Promise<{ address: string; family: number }> {
	return dns.promises.lookup(host, opts);
}

/** 去除 ::ffff: 前缀、方括号、区域编号与 /CIDR 掩码。 */
export function normalizeIpAddress(raw: unknown): string {
	let s = typeof raw === 'string' ? raw.trim() : '';
	if (!s) return '';
	const slash = s.indexOf('/');
	if (slash >= 0) {
		s = s.slice(0, slash).trim();
	}
	const zone = s.indexOf('%');
	if (zone >= 0) {
		s = s.slice(0, zone).trim();
		if (s.endsWith('%')) s = s.slice(0, -1).trim();
	}
	if (s.startsWith('[') && !s.includes(']') && zone >= 0) {
		// 处理 [fe80::1%eth0] 被截断为 [fe80::1 的场景
		s = s.slice(1).trim();
	}
	if (s.startsWith('[') && s.endsWith(']')) {
		s = s.slice(1, -1).trim();
	}
	if (/^::ffff:/i.test(s)) {
		s = s.slice(7).trim();
	}
	return s;
}

/** 校验是否为合法点分十进制 IPv4 地址（0-255）。 */
export function isValidIpv4(raw: unknown): boolean {
	const s = normalizeIpAddress(raw);
	if (!s) return false;
	const parts = s.split('.');
	if (parts.length !== 4) return false;
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return false;
		if (part.length > 1 && part.startsWith('0')) return false;
		const n = Number(part);
		if (!Number.isInteger(n) || n < 0 || n > 255) return false;
	}
	return true;
}

/** 判断地址是否属于回环地址（127.0.0.0/8 / ::1 / localhost）。 */
export function isLoopbackIp(raw: unknown): boolean {
	const s = normalizeIpAddress(raw).toLowerCase();
	if (!s) return false;
	if (s === '::1' || s === '0:0:0:0:0:0:0:1' || s === 'localhost') return true;
	if (isValidIpv4(s)) {
		return s.startsWith('127.');
	}
	return false;
}

/** 从 URL / host:port / [ipv6]:port / 裸 IP 中提取纯净主机名或 IP。 */
export function extractTargetHostFromEndpoint(raw: string | null | undefined): string {
	const s = typeof raw === 'string' ? raw.trim() : '';
	if (!s) return '';
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
		try {
			const u = new URL(s);
			return normalizeIpAddress(u.hostname);
		} catch {
			return '';
		}
	}
	if (s.startsWith('[')) {
		const end = s.indexOf(']');
		if (end > 1) return normalizeIpAddress(s.slice(1, end));
	}
	const barePath = s.split('/')[0]?.trim() ?? '';
	if (!barePath) return '';
	if (net.isIP(barePath) === 6) {
		return normalizeIpAddress(barePath);
	}
	const firstColon = barePath.indexOf(':');
	const lastColon = barePath.lastIndexOf(':');
	if (firstColon > 0 && firstColon === lastColon) {
		const hostPart = barePath.slice(0, firstColon).trim();
		const portPart = barePath.slice(firstColon + 1).trim();
		if (/^\d+$/.test(portPart)) return normalizeIpAddress(hostPart);
	}
	return normalizeIpAddress(barePath);
}

/** 解析 Linux `ip route get <target>` 输出中的实际出接口 dev 与源地址 src。 */
export function parseIpRouteGetOutput(stdout: string): { dev: string; src: string } | null {
	const lines = String(stdout ?? '')
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	for (const line of lines) {
		if (/^(unreachable|prohibit|blackhole|throw|local|broadcast|multicast|anycast)\b/i.test(line)) {
			continue;
		}
		if (/^RTNETLINK\b/i.test(line)) continue;
		const devMatch = /\bdev\s+(\S+)/.exec(line);
		if (!devMatch) continue;
		const dev = (devMatch[1] ?? '').split('@')[0]?.trim() ?? '';
		if (!dev || dev === 'lo') continue;
		const srcMatch = /\bsrc\s+(\S+)/.exec(line);
		const src = srcMatch ? normalizeIpAddress(srcMatch[1]) : '';
		return { dev, src };
	}
	return null;
}

/** 解析 Linux `ip -4 route show default` 输出中的默认路由出接口 dev 与源地址 src。 */
export function parseDefaultRouteDev(stdout: string): { dev: string; src: string } | null {
	const lines = String(stdout ?? '')
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	for (const line of lines) {
		if (!/^default\b/i.test(line)) continue;
		const devMatch = /\bdev\s+(\S+)/.exec(line);
		if (!devMatch) continue;
		const dev = (devMatch[1] ?? '').split('@')[0]?.trim() ?? '';
		if (!dev || dev === 'lo') continue;
		const srcMatch = /\bsrc\s+(\S+)/.exec(line);
		const src = srcMatch ? normalizeIpAddress(srcMatch[1]) : '';
		return { dev, src };
	}
	return null;
}

/** 校验 PCI 是否为仍在操作系统中托管的物理以太网口（有内核 netdev 且 driver != vfio-pci）。 */
export function isOsResidentPci(
	pci: string,
	pciNics: PciNic[],
	readDriverFn: (p: string) => string = readPciDriver,
): boolean {
	const norm = normalizePciId(pci);
	if (!norm) return false;
	const entry = pciNics.find((d) => normalizePciId(d?.pci) === norm);
	if (!entry) return false;
	const ifnames = Array.isArray(entry.ifnames) ? entry.ifnames.filter(Boolean) : [];
	if (ifnames.length === 0) return false;
	const entryDrv = typeof entry.driver === 'string' ? entry.driver.trim().toLowerCase() : '';
	if (entryDrv === 'vfio-pci') return false;
	const liveDrv = readDriverFn(norm).trim().toLowerCase();
	if (liveDrv === 'vfio-pci') return false;
	return true;
}

function sanitizeIfnameToken(raw: string): string {
	const token = String(raw ?? '').trim().split('@')[0]?.trim() ?? '';
	if (!token || token === 'lo' || token.includes('/') || token.includes('\\') || token.includes('..')) {
		return '';
	}
	return token;
}

/**
 * 将内核 netdev 名（含直接物理口、VLAN、bond、linux bridge）向下追溯到底层物理以太网 PCI（仅 os_resident）。
 * 采用纯 sysfs `/sys/class/net/<dev>/lower_*` 与 `brif/*` 遍历，不依赖外部工具，且含环路保护。
 */
export function resolveNetdevToPhysicalOsPcis(
	ifname: string,
	pciNics: PciNic[],
	deps?: MgmtNicProbeDeps,
): string[] {
	const start = sanitizeIfnameToken(ifname);
	if (!start) return [];

	const platform = deps?.platform ?? process.platform;
	const readDriverFn = deps?.readPciDriver ?? readPciDriver;
	const hasCustomSysfs = Boolean(
		deps?.sysClassNetRoot || deps?.existsSync || deps?.readdirSync || deps?.realpathSync,
	);
	const useSysfs = platform !== 'win32' || hasCustomSysfs;
	const sysRoot = deps?.sysClassNetRoot ?? '/sys/class/net';
	const existsFn = deps?.existsSync ?? ((p: string) => fs.existsSync(p));
	const readdirFn = deps?.readdirSync ?? ((p: string) => fs.readdirSync(p));
	const realpathFn = deps?.realpathSync ?? ((p: string) => fs.realpathSync(p));

	const queue: string[] = [start];
	const visited = new Set<string>();
	const found = new Set<string>();

	while (queue.length > 0 && visited.size < SYSFS_MAX_HOPS) {
		const cur = queue.shift()!;
		if (visited.has(cur)) continue;
		visited.add(cur);

		for (const d of pciNics) {
			const pci = normalizePciId(d?.pci);
			if (!pci) continue;
			const ifnames = Array.isArray(d.ifnames) ? d.ifnames.map((x) => String(x ?? '').trim()) : [];
			if (ifnames.includes(cur) && isOsResidentPci(pci, pciNics, readDriverFn)) {
				found.add(pci);
			}
		}

		if (!useSysfs) continue;

		const devDir = joinFsPath(sysRoot, cur);
		const deviceLink = joinFsPath(devDir, 'device');
		try {
			if (existsFn(deviceLink)) {
				const real = realpathFn(deviceLink);
				// 多级 PCIe 桥路径含 root port 与末端设备多个 BDF，必须取最后一个末端设备 BDF
				const matches = real.match(PCI_BDF_GLOBAL_RE);
				const leafBdf = matches && matches.length > 0 ? matches[matches.length - 1] : '';
				if (leafBdf) {
					const pci = normalizePciId(leafBdf.toLowerCase());
					if (isOsResidentPci(pci, pciNics, readDriverFn)) {
						found.add(pci);
					}
				}
			}
		} catch {
			// ignore broken symlink or permission error
		}

		try {
			if (existsFn(devDir)) {
				const entries = readdirFn(devDir);
				for (const entry of entries) {
					if (!entry.startsWith('lower_')) continue;
					let nextIf = '';
					try {
						const realLower = realpathFn(joinFsPath(devDir, entry)).replace(/\\/g, '/');
						nextIf = sanitizeIfnameToken(path.posix.basename(realLower));
					} catch {
						nextIf = sanitizeIfnameToken(entry.slice('lower_'.length));
					}
					if (nextIf && !visited.has(nextIf)) {
						queue.push(nextIf);
					}
				}
			}
		} catch {
			// ignore
		}

		const brifDir = joinFsPath(devDir, 'brif');
		try {
			if (existsFn(brifDir)) {
				const members = readdirFn(brifDir);
				for (const member of members) {
					const nextIf = sanitizeIfnameToken(member);
					if (nextIf && !visited.has(nextIf)) {
						queue.push(nextIf);
					}
				}
			}
		} catch {
			// ignore
		}
	}

	return Array.from(found).sort((a, b) => a.localeCompare(b));
}

/** 获取某个 os_resident 物理 PCI 当前可用作回调管理的 OS IPv4（含地址挂在上层 bridge/bond/VLAN 的场景）。 */
export function findOsIpv4ForPci(
	pci: string,
	pciNics: PciNic[],
	osNicState: Record<string, { ipv4?: string; pci?: string }>,
	deps?: MgmtNicProbeDeps,
): string {
	const norm = normalizePciId(pci);
	if (!norm) return '';
	const readDriverFn = deps?.readPciDriver ?? readPciDriver;
	if (!isOsResidentPci(norm, pciNics, readDriverFn)) return '';

	const pickValidV4 = (raw: string | undefined): string => {
		const ip = normalizeIpAddress(raw);
		return ip && isValidIpv4(ip) && !isLoopbackIp(ip) ? ip : '';
	};

	const entry = pciNics.find((d) => normalizePciId(d?.pci) === norm);
	for (const ifn of entry?.ifnames ?? []) {
		const ip = pickValidV4(osNicState[ifn]?.ipv4);
		if (ip) return ip;
	}

	for (const st of Object.values(osNicState)) {
		if (normalizePciId(st?.pci) !== norm) continue;
		const ip = pickValidV4(st?.ipv4);
		if (ip) return ip;
	}

	for (const [ifn, st] of Object.entries(osNicState)) {
		const ip = pickValidV4(st?.ipv4);
		if (!ip) continue;
		const resolvedPcis = resolveNetdevToPhysicalOsPcis(ifn, pciNics, deps);
		if (resolvedPcis.includes(norm)) return ip;
	}

	return '';
}

/** 将 HTTP socket localAddress 映射到当前本机对应的 os_resident 物理 PCI 列表。 */
export function resolveLocalAddressToOsPcis(
	localAddress: string | null | undefined,
	pciNics: PciNic[],
	deps?: MgmtNicProbeDeps,
): LocalAddressResolveResult {
	const ip = normalizeIpAddress(localAddress);
	const isLoopback = isLoopbackIp(ip);
	if (!ip || isLoopback) {
		return { ip, isLoopback, ifnames: [], pcis: [] };
	}

	const netIfsFn = deps?.networkInterfaces ?? os.networkInterfaces;
	let ifaceMap: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {};
	try {
		ifaceMap = netIfsFn() ?? {};
	} catch {
		ifaceMap = {};
	}

	const matchedIfnames = new Set<string>();
	for (const [rawIfname, addrs] of Object.entries(ifaceMap)) {
		if (!addrs || rawIfname === 'lo') continue;
		const cleanIfname = sanitizeIfnameToken(rawIfname);
		if (!cleanIfname) continue;
		for (const info of addrs) {
			if (!info || info.internal) continue;
			const addrNorm = normalizeIpAddress(info.address);
			if (addrNorm && addrNorm === ip) {
				matchedIfnames.add(cleanIfname);
			}
		}
	}

	const pcis = new Set<string>();
	for (const ifn of matchedIfnames) {
		for (const pci of resolveNetdevToPhysicalOsPcis(ifn, pciNics, deps)) {
			pcis.add(pci);
		}
	}

	return {
		ip,
		isLoopback,
		ifnames: Array.from(matchedIfnames),
		pcis: Array.from(pcis).sort((a, b) => a.localeCompare(b)),
	};
}

/** 带短超时的主机解析（IPv4 优先；IP 字面量立即返回）。 */
export async function resolveHostToIp(
	host: string,
	timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
	deps?: MgmtNicProbeDeps,
): Promise<string | null> {
	const clean = extractTargetHostFromEndpoint(host) || normalizeIpAddress(host);
	if (!clean) return null;
	if (isValidIpv4(clean) || net.isIP(clean) === 6) return clean;

	const lookupFn = deps?.dnsLookup ?? defaultDnsLookup;
	const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		const res = await Promise.race([
			lookupFn(clean, { family: 4 }),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`dns lookup timeout: ${clean}`)), ms);
			}),
		]);
		const ip = normalizeIpAddress(res?.address);
		if (isValidIpv4(ip) || net.isIP(ip) === 6) return ip;
		return null;
	} catch {
		return null;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** 执行 `ip route get <targetIp>`，在非 Linux（且未注入 mock）时安全跳过并返回 null。 */
export async function runIpRouteGet(
	targetIp: string,
	timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
	deps?: MgmtNicProbeDeps,
): Promise<{ dev: string; src: string } | null> {
	const ip = normalizeIpAddress(targetIp);
	if (!ip || net.isIP(ip) === 0) return null;

	const platform = deps?.platform ?? process.platform;
	if (platform === 'win32' && !deps?.execFileAsync) {
		return null;
	}

	const execFn = deps?.execFileAsync ?? defaultExecFileAsync;
	const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
	try {
		const args = net.isIP(ip) === 6 ? ['-6', 'route', 'get', ip] : ['route', 'get', ip];
		const { stdout } = await execFn('ip', args, { timeout: ms });
		return parseIpRouteGetOutput(stdout);
	} catch {
		return null;
	}
}

/** 执行 `ip -4 route show default`，在非 Linux（且未注入 mock）时安全跳过并返回 null。 */
export async function runDefaultRouteProbe(
	timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
	deps?: MgmtNicProbeDeps,
): Promise<{ dev: string; src: string } | null> {
	const platform = deps?.platform ?? process.platform;
	if (platform === 'win32' && !deps?.execFileAsync) {
		return null;
	}

	const execFn = deps?.execFileAsync ?? defaultExecFileAsync;
	const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
	try {
		const { stdout } = await execFn('ip', ['-4', 'route', 'show', 'default'], { timeout: ms });
		return parseDefaultRouteDev(stdout);
	} catch {
		return null;
	}
}

async function probeEndpointRoute(
	targetHost: string,
	timeoutMs: number,
	pciNics: PciNic[],
	deps?: MgmtNicProbeDeps,
): Promise<RouteProbeHit> {
	const resolvedIp = await resolveHostToIp(targetHost, timeoutMs, deps);
	if (!resolvedIp) {
		return { target: targetHost, resolvedIp: null, dev: null, src: '', pcis: [], ok: false };
	}
	const route = await runIpRouteGet(resolvedIp, timeoutMs, deps);
	if (!route) {
		return { target: targetHost, resolvedIp, dev: null, src: '', pcis: [], ok: false };
	}
	const pcis = resolveNetdevToPhysicalOsPcis(route.dev, pciNics, deps);
	return {
		target: targetHost,
		resolvedIp,
		dev: route.dev,
		src: route.src,
		pcis,
		ok: pcis.length > 0,
	};
}

/** 并行探测去往 SDN Console 与 CSMCTL 的内核路由出接口（同主机只探测一次）。 */
export async function resolveControlPlaneRoutes(
	paths: Paths,
	pciNics: PciNic[],
	deps?: MgmtNicProbeDeps,
): Promise<ControlPlaneRoutesResult> {
	const rawSdnc =
		deps && Object.prototype.hasOwnProperty.call(deps, 'sdncConsoleBase')
			? deps.sdncConsoleBase ?? ''
			: readSdncConsoleBase(paths) ?? '';
	const rawCsmctl =
		deps && Object.prototype.hasOwnProperty.call(deps, 'sdncCsmctlAddress')
			? deps.sdncCsmctlAddress ?? ''
			: readSdncCsmctlAddress(paths) ?? '';

	const sdncHost = extractTargetHostFromEndpoint(rawSdnc);
	const csmctlHost = extractTargetHostFromEndpoint(rawCsmctl);
	const hasConfiguredTarget = Boolean(sdncHost || csmctlHost);
	if (!hasConfiguredTarget) {
		return {
			hasConfiguredTarget: false,
			sdnc: null,
			csmctl: null,
			primaryPci: null,
			controlPlanePcis: [],
			primarySrcIpv4: '',
		};
	}

	const timeoutMs = deps?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const uniqueHosts = Array.from(new Set([sdncHost, csmctlHost].filter(Boolean)));
	const probeEntries = await Promise.all(
		uniqueHosts.map(async (host) => [host, await probeEndpointRoute(host, timeoutMs, pciNics, deps)] as const),
	);
	const byHost = new Map<string, RouteProbeHit>(probeEntries);

	const sdnc = sdncHost ? byHost.get(sdncHost) ?? null : null;
	const csmctl = csmctlHost ? byHost.get(csmctlHost) ?? null : null;

	const pcis = new Set<string>();
	for (const hit of [sdnc, csmctl]) {
		if (!hit?.ok) continue;
		for (const p of hit.pcis) pcis.add(p);
	}

	const primaryHit = sdnc?.ok ? sdnc : csmctl?.ok ? csmctl : null;
	const primaryPci = primaryHit?.pcis[0] ?? null;
	const primarySrcIpv4 = primaryHit && isValidIpv4(primaryHit.src) ? primaryHit.src : '';

	return {
		hasConfiguredTarget,
		sdnc,
		csmctl,
		primaryPci,
		controlPlanePcis: Array.from(pcis).sort((a, b) => a.localeCompare(b)),
		primarySrcIpv4,
	};
}

function emitRuntimeFallbackWarn(msg: string, customWarn?: (m: string) => void): void {
	if (customWarn) {
		customWarn(msg);
		return;
	}
	const now = Date.now();
	if (now - lastRuntimeFallbackWarnMs >= RUNTIME_FALLBACK_WARN_INTERVAL_MS) {
		lastRuntimeFallbackWarnMs = now;
		console.warn(msg);
	}
}

/**
 * 直接读取 `mgmt_routes.json` 获取托管路由对应的 OS 物理 PCI（仅 os_resident），
 * 与 `mgmtRoutes.ts` 保持零循环依赖；即使尚未填写 SDNC 地址，也可提前保护管理路由承载口不被初始化进 VPP。
 */
export function readManagedMgmtRoutePcis(
	paths: Paths,
	pciNics: PciNic[],
	deps?: MgmtNicProbeDeps,
): string[] {
	const filePath = resolveMgmtRoutesConfPath(paths);
	try {
		if (!fs.existsSync(filePath)) return [];
		const raw = fs.readFileSync(filePath, 'utf-8');
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
		const routes = Array.isArray((parsed as { routes?: unknown }).routes)
			? ((parsed as { routes: unknown[] }).routes)
			: [];
		const readDriverFn = deps?.readPciDriver ?? readPciDriver;
		const out = new Set<string>();
		for (const item of routes) {
			if (!item || typeof item !== 'object') continue;
			const rec = item as { dev?: unknown; pci?: unknown };
			const dev = typeof rec.dev === 'string' ? rec.dev.trim() : '';
			if (dev) {
				for (const p of resolveNetdevToPhysicalOsPcis(dev, pciNics, deps)) {
					out.add(p);
				}
			}
			const pci = normalizePciId(rec.pci);
			if (pci && isOsResidentPci(pci, pciNics, readDriverFn)) {
				out.add(pci);
			}
		}
		return Array.from(out).sort((a, b) => a.localeCompare(b));
	} catch {
		return [];
	}
}

/**
 * 计算管理口保护集与更新 state 中的访问口/控制面口身份（§5.2 / §5.4 / §9.4）：
 * 1) `state.mgmt_pci` 空且为 HTTP 会话请求时，按 TCP 目的地址映射到 os_resident PCI 写入一次；
 * 2) 已有 `state.mgmt_pci` 时绝不自动覆盖；无会话时不写盘锁死，仅运行时回退并记 warning；
 * 3) `state.control_plane_pci` 按实时控制面路由刷新：收敛回 mgmt_pci 或目标清空时自动清零释放旧卡。
 */
export async function resolveMgmtProtectionContext(params: {
	paths: Paths;
	state: Record<string, unknown>;
	pciNics: PciNic[];
	requestLocalAddress?: string | null;
	persistFromSession?: boolean;
	deps?: MgmtNicProbeDeps;
}): Promise<MgmtProtectionContext> {
	const { paths, state, pciNics, deps } = params;
	const timeoutMs = deps?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const readDriverFn = deps?.readPciDriver ?? readPciDriver;

	const curMgmt = normalizePciId(state.mgmt_pci) || null;
	const rawPersistedMgmtPcis = Array.isArray(state.mgmt_pcis)
		? (state.mgmt_pcis as unknown[]).map((x) => normalizePciId(x)).filter(Boolean)
		: [];
	const cachedCp = normalizePciId(state.control_plane_pci) || null;

	const requestLocal = resolveLocalAddressToOsPcis(params.requestLocalAddress, pciNics, deps);
	const controlPlaneRoutes = await resolveControlPlaneRoutes(paths, pciNics, deps);

	let stateChanged = false;
	let mgmtPciFilled = false;
	let controlPlanePciChanged = false;
	let mgmtPci: string | null = curMgmt;
	let mgmtPcis: string[] = Array.from(
		new Set([curMgmt, ...rawPersistedMgmtPcis].filter((x): x is string => Boolean(x))),
	);
	if (!mgmtPci && params.persistFromSession && requestLocal.pcis.length > 0) {
		mgmtPci = requestLocal.pcis[0] ?? null;
		if (mgmtPci) {
			state.mgmt_pci = mgmtPci;
			mgmtPcis = [...requestLocal.pcis];
			if (mgmtPcis.length > 1) {
				state.mgmt_pcis = mgmtPcis;
			}
			mgmtPciFilled = true;
			stateChanged = true;
		}
	}
	const mgmtPciLocked = Boolean(mgmtPci);
	const sessionMgmtPci = mgmtPci ?? requestLocal.pcis[0] ?? null;
	const effectiveAccessPcis = mgmtPcis.length > 0 ? mgmtPcis : requestLocal.pcis;
	const accessMgmtSet = new Set(effectiveAccessPcis);
	const canPersistControlPlane = mgmtPciLocked || Boolean(params.persistFromSession);

	let liveCpPcis: string[] = [];
	let controlPlanePci: string | null = null;
	if (!controlPlaneRoutes.hasConfiguredTarget) {
		liveCpPcis = [];
		controlPlanePci = null;
		if (cachedCp !== null) {
			state.control_plane_pci = null;
			controlPlanePciChanged = true;
			stateChanged = true;
		}
	} else if (controlPlaneRoutes.controlPlanePcis.length > 0) {
		liveCpPcis = controlPlaneRoutes.controlPlanePcis;
		const nonAccessCpPcis = liveCpPcis.filter((p) => !accessMgmtSet.has(p));
		const distinctCp =
			accessMgmtSet.size > 0
				? (controlPlaneRoutes.primaryPci && !accessMgmtSet.has(controlPlaneRoutes.primaryPci)
					? controlPlaneRoutes.primaryPci
					: (nonAccessCpPcis[0] ?? null))
				: controlPlaneRoutes.primaryPci;
		controlPlanePci = distinctCp ?? null;
		if (canPersistControlPlane && (cachedCp ?? null) !== (controlPlanePci ?? null)) {
			state.control_plane_pci = controlPlanePci;
			controlPlanePciChanged = true;
			stateChanged = true;
		}
	} else {
		// 实时探测失败或非 Linux：仅当缓存仍指向另一张不同网卡时临时回退保护，防止并发/掉线时误删保护
		if (cachedCp && accessMgmtSet.has(cachedCp)) {
			if (canPersistControlPlane) {
				state.control_plane_pci = null;
				controlPlanePciChanged = true;
				stateChanged = true;
			}
			liveCpPcis = [];
			controlPlanePci = null;
		} else {
			controlPlanePci = cachedCp;
			liveCpPcis = cachedCp ? [cachedCp] : [];
		}
	}

	let usedRuntimeFallback = false;
	const runtimeFallbackPcis: string[] = [];
	let effectiveMgmtPci: string | null = mgmtPci ?? requestLocal.pcis[0] ?? null;

	if (!mgmtPci && requestLocal.pcis.length === 0) {
		usedRuntimeFallback = true;
		const defaultRoute = await runDefaultRouteProbe(timeoutMs, deps);
		const defPcis = defaultRoute ? resolveNetdevToPhysicalOsPcis(defaultRoute.dev, pciNics, deps) : [];
		if (defPcis.length > 0) {
			for (const p of defPcis) runtimeFallbackPcis.push(p);
			effectiveMgmtPci = defPcis[0] ?? null;
		} else {
			const osFallback = defaultMgmtPciFromOs(pciNics, readDriverFn);
			if (osFallback) {
				runtimeFallbackPcis.push(osFallback);
				effectiveMgmtPci = osFallback;
			} else if (controlPlanePci) {
				effectiveMgmtPci = controlPlanePci;
			}
		}
		emitRuntimeFallbackWarn(
			`[mgmtNicResolver] state.mgmt_pci 为空且无有效 HTTP 会话来源地址（local=${requestLocal.ip || '-'}），` +
				`仅运行时临时兜底保护 [${Array.from(new Set([...runtimeFallbackPcis, ...liveCpPcis])).join(', ') || '-'}]，不落盘锁定`,
			deps?.warn,
		);
	}

	const mgmtRoutePcis = readManagedMgmtRoutePcis(paths, pciNics, deps);

	const protectedSet = new Set<string>();
	for (const p of [
		mgmtPci,
		...mgmtPcis,
		effectiveMgmtPci,
		...requestLocal.pcis,
		...liveCpPcis,
		...mgmtRoutePcis,
		...runtimeFallbackPcis,
	]) {
		const norm = normalizePciId(p);
		if (norm) protectedSet.add(norm);
	}
	const protectedMgmtPcis = Array.from(protectedSet).sort((a, b) => a.localeCompare(b));
	const isSeparated = Boolean(effectiveAccessPcis.length > 0 && controlPlanePci && !accessMgmtSet.has(controlPlanePci));

	return {
		mgmtPci,
		mgmtPciLocked,
		sessionMgmtPci,
		effectiveAccessPcis,
		mgmtPcis,
		mgmtPciFilled,
		effectiveMgmtPci,
		controlPlanePci,
		controlPlanePciChanged,
		controlPlanePcis: liveCpPcis,
		mgmtRoutePcis,
		requestLocalOsPcis: requestLocal.pcis,
		protectedMgmtPcis,
		isSeparated,
		usedRuntimeFallback,
		stateChanged,
		controlPlaneRoutes,
		requestLocal,
	};
}

/**
 * 仅合并回写 mgmt_pci / mgmt_pcis / control_plane_pci，防止并发的 /status 等异步探测用旧 state 快照覆盖
 * 刚执行的 factory_reset / apply_restart 结果。
 */
export function persistMgmtContextChanges(paths: Paths, ctx: MgmtProtectionContext): boolean {
	if (!ctx.stateChanged) return false;
	const fresh = loadState(paths) as Record<string, unknown>;
	let dirty = false;
	if (ctx.mgmtPciFilled && ctx.mgmtPci && !normalizePciId(fresh.mgmt_pci)) {
		fresh.mgmt_pci = ctx.mgmtPci;
		if (ctx.mgmtPcis.length > 1) {
			fresh.mgmt_pcis = ctx.mgmtPcis;
		}
		dirty = true;
	}
	if (ctx.controlPlanePciChanged) {
		const nextCp = ctx.controlPlanePci ?? null;
		const freshCp = normalizePciId(fresh.control_plane_pci) || null;
		if (freshCp !== nextCp) {
			fresh.control_plane_pci = nextCp;
			dirty = true;
		}
	}
	if (!dirty) return false;
	saveState(paths, fresh as JsonObject);
	return true;
}
