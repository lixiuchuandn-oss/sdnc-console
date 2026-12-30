/**
 * OS 管理口 IPv4 静态路由管理与持久化（`/usr/local/src/vrconf/mgmt_routes.json`）：
 * - 严格作用域：仅操作 Linux 内核 `main` 路由表中 OS 驻留管理口的 IPv4 静态路由；
 *   绝对不触碰 VPP/FRR 数据面口（WAN/LAN/辅助口 / vsw* / vfio-pci）。
 * - 持久化策略：不改写 `/etc/netplan/*.yaml`、不触发全局 `netplan apply`，
 *   改为权威 JSON 落盘 + `ip -4 route replace/del` 单条增量执行 + 启动退避重放与 60s 周期自愈。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { serviceReachabilityForStatus } from '../../lib/serviceReachability.js';
import {
	getPaths,
	listOsNics,
	listPciNicsDetailed,
	loadState,
	readJsonIfExists,
	readNicRolesConf,
	resolveMgmtRoutesConfPath,
	writeJsonAtomic,
	type JsonObject,
	type OsNic,
	type Paths,
	type PciNic,
} from '../../vrwizard.js';
import {
	isLoopbackIp,
	isOsResidentPci,
	isValidIpv4,
	normalizeIpAddress,
	resolveControlPlaneRoutes,
	resolveLocalAddressToOsPcis,
	resolveNetdevToPhysicalOsPcis,
	type ControlPlaneRoutesResult,
	type MgmtNicProbeDeps,
	type RouteProbeHit,
} from './mgmtNicResolver.js';
import { normalizePciId } from './nicIdentity.js';

export type ManagedMgmtRoute = {
	id: string;
	family: 'ipv4';
	dst: string;
	gateway: string;
	dev: string;
	pci: string;
	mac: string;
	metric: number | null;
	onlink: boolean;
	comment: string;
	created_at: string;
	updated_at: string;
};

export type MgmtRoutesFile = {
	schema_version: 1;
	updated_at: string;
	routes: ManagedMgmtRoute[];
};

export type KernelIpv4Route = {
	dst: string;
	gateway: string;
	dev: string;
	proto: string;
	scope: string;
	metric: number | null;
	src: string;
	onlink: boolean;
	linkdown: boolean;
	raw: string;
};

export type WhitelistOsIface = {
	name: string;
	ipv4s: string[];
	operstate: string;
	pci: string;
	mac: string;
	role_tags: Array<'access' | 'control_plane' | 'route_bound'>;
};

export type ManagedMgmtRouteView = ManagedMgmtRoute & {
	in_kernel: boolean;
	status: 'active' | 'missing' | 'iface_down' | 'error';
	status_detail?: string;
	matches_control_plane?: boolean;
};

export type SystemOsRouteView = KernelIpv4Route;

export type ControllerRouteMode = 'direct' | 'default' | 'static' | 'other' | 'none' | 'unconfigured';

export type ControlPlaneRouteSummary = {
	sdnc_target: string | null;
	sdnc_resolved_ip: string | null;
	sdnc_dev: string | null;
	sdnc_src: string;
	sdnc_ok: boolean;
	sdnc_route_mode: ControllerRouteMode;
	sdnc_reachable: boolean | null;
	csmctl_target: string | null;
	csmctl_resolved_ip: string | null;
	csmctl_dev: string | null;
	csmctl_src: string;
	csmctl_ok: boolean;
	csmctl_route_mode: ControllerRouteMode;
	csmctl_reachable: boolean | null;
};

export type MgmtRouteInput = {
	dst?: unknown;
	gateway?: unknown;
	dev?: unknown;
	onlink?: unknown;
	metric?: unknown;
	comment?: unknown;
};

export type MgmtRoutesDeps = {
	platform?: NodeJS.Platform;
	execFileAsync?: (file: string, args: string[], opts: { timeout: number }) => Promise<{ stdout: string; stderr: string }>;
	listOsNics?: () => OsNic[];
	listPciNicsDetailed?: (params: { rolesConf: JsonObject | null }) => PciNic[];
	networkInterfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
	probeDeps?: MgmtNicProbeDeps;
	serviceReachability?: { sdnc_console: boolean | null; sdnc_csmctl: boolean | null };
	now?: () => Date;
	onRouteRestored?: () => void;
	log?: (msg: string) => void;
	warn?: (msg: string) => void;
};

export class MgmtRouteError extends Error {
	readonly status: number;
	readonly suggestedCidr?: string;

	constructor(message: string, status = 400, opts?: { suggestedCidr?: string }) {
		super(message);
		this.name = 'MgmtRouteError';
		this.status = status;
		if (opts?.suggestedCidr) this.suggestedCidr = opts.suggestedCidr;
	}
}

const DEFAULT_CMD_TIMEOUT_MS = 3000;
const MAX_METRIC = 4294967295;
const MAX_COMMENT_LEN = 64;
const EXCLUDED_IFACE_PREFIXES = ['vsw', 'pimreg', 'docker', 'veth', 'virbr', 'tun', 'tap'];

const RESERVED_CIDRS: Array<{ label: string; net: number; prefix: number }> = [
	{ label: '0.0.0.0/8（未指定/默认网段）', net: 0x00000000, prefix: 8 },
	{ label: '127.0.0.0/8（回环网段）', net: 0x7f000000, prefix: 8 },
	{ label: '169.254.0.0/16（链路本地网段）', net: 0xa9fe0000, prefix: 16 },
	{ label: '224.0.0.0/4（组播网段）', net: 0xe0000000, prefix: 4 },
	{ label: '240.0.0.0/4（保留/广播网段）', net: 0xf0000000, prefix: 4 },
];

let mutationMutexTail: Promise<void> = Promise.resolve();

/** 串行化所有管理口路由增/改/删及后台自愈，避免并发写盘与内核竞争。 */
export function withMgmtRoutesLock<T>(fn: () => Promise<T>): Promise<T> {
	const run = mutationMutexTail.then(fn, fn);
	mutationMutexTail = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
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
			{ encoding: 'utf8', timeout: opts.timeout, maxBuffer: 512 * 1024 },
			(err, stdout, stderr) => {
				if (err) {
					const e = err as Error & { stdout?: unknown; stderr?: unknown; code?: unknown };
					const stderrStr = String(stderr ?? e.stderr ?? '').trim();
					const msg = stderrStr || e.message || String(err);
					const wrapped = new Error(msg) as Error & { stderr?: string; stdout?: string; code?: unknown };
					wrapped.stderr = stderrStr;
					wrapped.stdout = String(stdout ?? e.stdout ?? '');
					wrapped.code = e.code;
					reject(wrapped);
					return;
				}
				resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
			},
		);
	});
}

function assertLinuxExecutionSupported(deps?: MgmtRoutesDeps): void {
	const platform = deps?.platform ?? process.platform;
	if (platform === 'win32' && !deps?.execFileAsync) {
		throw new MgmtRouteError('当前运行在 Windows 开发环境，不支持直接操作 Linux 内核管理路由', 400);
	}
}

function getEffectiveProbeDeps(deps?: MgmtRoutesDeps): MgmtNicProbeDeps | undefined {
	if (!deps?.probeDeps && !deps?.platform && !deps?.execFileAsync && !deps?.networkInterfaces) {
		return undefined;
	}
	return {
		...(deps?.probeDeps ?? {}),
		...(deps?.platform && !deps?.probeDeps?.platform ? { platform: deps.platform } : {}),
		...(deps?.execFileAsync && !deps?.probeDeps?.execFileAsync ? { execFileAsync: deps.execFileAsync } : {}),
		...(deps?.networkInterfaces && !deps?.probeDeps?.networkInterfaces
			? { networkInterfaces: deps.networkInterfaces }
			: {}),
	};
}

/** 严格将合法点分十进制 IPv4 转为无符号 32 位整数（强制 >>> 0 防止高比特溢出为负数）。 */
export function ipv4ToUint32(raw: string): number | null {
	const s = normalizeIpAddress(raw);
	if (!isValidIpv4(s)) return null;
	const parts = s.split('.').map((x) => Number(x));
	if (parts.length !== 4) return null;
	return (((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0);
}

export function uint32ToIpv4(num: number): string {
	const u = num >>> 0;
	return `${(u >>> 24) & 255}.${(u >>> 16) & 255}.${(u >>> 8) & 255}.${u & 255}`;
}

export function prefixToMaskUint32(prefix: number): number {
	if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return 0;
	if (prefix === 0) return 0;
	return (0xffffffff << (32 - prefix)) >>> 0;
}

export type ParsedStrictCidr =
	| { ok: true; cidr: string; networkInt: number; maskInt: number; prefix: number }
	| { ok: false; error: string; suggestedCidr?: string };

/** 严格校验 IPv4 CIDR：拒绝 0.0.0.0/0、非网络号主机位及格式错误。 */
export function parseIpv4CidrStrict(raw: unknown): ParsedStrictCidr {
	const t = typeof raw === 'string' ? raw.trim() : '';
	if (!t) return { ok: false, error: '目的网段不能为空' };
	if (/\s/.test(t)) return { ok: false, error: '目的网段不能包含空格' };
	const slash = t.indexOf('/');
	if (slash <= 0 || slash !== t.lastIndexOf('/')) {
		return { ok: false, error: '目的网段必须为 IPv4 CIDR 格式（例如 10.202.8.0/25）' };
	}
	const ipPart = t.slice(0, slash);
	const pfxPart = t.slice(slash + 1);
	if (!isValidIpv4(ipPart)) {
		return { ok: false, error: `目的网段 IP 格式无效：${ipPart}` };
	}
	if (!/^\d{1,2}$/.test(pfxPart) || (pfxPart.length > 1 && pfxPart.startsWith('0'))) {
		return { ok: false, error: `目的网段掩码位数无效：${pfxPart}` };
	}
	const prefix = Number(pfxPart);
	if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
		return { ok: false, error: '目的网段掩码位数须在 1 ~ 32 之间' };
	}
	if (prefix === 0) {
		return { ok: false, error: '禁止通过本页面下发或覆盖默认路由（0.0.0.0/0）' };
	}

	const ipInt = ipv4ToUint32(ipPart)!;
	const maskInt = prefixToMaskUint32(prefix);
	const networkInt = (ipInt & maskInt) >>> 0;
	const canonical = `${uint32ToIpv4(networkInt)}/${prefix}`;
	if (ipInt !== networkInt) {
		return {
			ok: false,
			error: `目的网段不能包含非零主机位，请改用网络号 ${canonical}`,
			suggestedCidr: canonical,
		};
	}

	return {
		ok: true,
		cidr: canonical,
		networkInt,
		maskInt,
		prefix,
	};
}

export type ParsedLooseCidr = {
	ip: string;
	ipInt: number;
	networkInt: number;
	broadcastInt: number;
	maskInt: number;
	prefix: number;
	networkCidr: string;
};

/** 宽松解析接口地址或内核路由前缀（支持省略 /32 时按 /32 处理）。 */
export function parseIpv4CidrLoose(raw: string): ParsedLooseCidr | null {
	const t = String(raw ?? '').trim();
	if (!t) return null;
	if (t === 'default') {
		return {
			ip: '0.0.0.0',
			ipInt: 0,
			networkInt: 0,
			broadcastInt: 0xffffffff,
			maskInt: 0,
			prefix: 0,
			networkCidr: '0.0.0.0/0',
		};
	}
	const slash = t.indexOf('/');
	const ipPart = slash >= 0 ? t.slice(0, slash) : t;
	const pfxPart = slash >= 0 ? t.slice(slash + 1) : '32';
	if (!isValidIpv4(ipPart)) return null;
	if (!/^\d{1,2}$/.test(pfxPart) || (pfxPart.length > 1 && pfxPart.startsWith('0'))) return null;
	const prefix = Number(pfxPart);
	if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;

	const ipInt = ipv4ToUint32(ipPart)!;
	const maskInt = prefixToMaskUint32(prefix);
	const networkInt = (ipInt & maskInt) >>> 0;
	const hostMask = (~maskInt) >>> 0;
	const broadcastInt = (networkInt | hostMask) >>> 0;
	return {
		ip: ipPart,
		ipInt,
		networkInt,
		broadcastInt,
		maskInt,
		prefix,
		networkCidr: `${uint32ToIpv4(networkInt)}/${prefix}`,
	};
}

export function cidrRangesOverlap(netA: number, prefixA: number, netB: number, prefixB: number): boolean {
	const minPrefix = Math.min(prefixA, prefixB);
	const mask = prefixToMaskUint32(minPrefix);
	return ((netA & mask) >>> 0) === ((netB & mask) >>> 0);
}

export function findReservedCidrOverlap(networkInt: number, prefix: number): string | null {
	for (const r of RESERVED_CIDRS) {
		if (cidrRangesOverlap(networkInt, prefix, r.net, r.prefix)) {
			return r.label;
		}
	}
	return null;
}

export function cidrContainsIp(cidrRaw: string, ipRaw: string): boolean {
	const parsed = parseIpv4CidrLoose(cidrRaw);
	const ipInt = ipv4ToUint32(ipRaw);
	if (!parsed || ipInt === null) return false;
	return ((ipInt & parsed.maskInt) >>> 0) === parsed.networkInt;
}

export function buildMgmtRouteId(dst: string): string {
	const slug = dst.trim().replace(/[^0-9a-zA-Z]+/g, '_').replace(/^_+|_+$/g, '');
	return `r_${slug}`;
}

export function parseIpRouteShowOutput(stdout: string): KernelIpv4Route[] {
	const out: KernelIpv4Route[] = [];
	for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const tokens = line.split(/\s+/);
		if (tokens.length === 0) continue;
		const first = tokens[0]!;
		if (/^(unreachable|prohibit|blackhole|throw|local|broadcast|multicast|anycast)$/i.test(first)) {
			continue;
		}
		const parsedDst = parseIpv4CidrLoose(first);
		if (!parsedDst) continue;

		let gateway = '';
		let dev = '';
		let proto = '';
		let scope = '';
		let metric: number | null = null;
		let src = '';
		let onlink = false;
		let linkdown = false;

		for (let i = 1; i < tokens.length; i++) {
			const tok = tokens[i]!;
			if (tok === 'via' && i + 1 < tokens.length) {
				gateway = normalizeIpAddress(tokens[++i]);
				continue;
			}
			if (tok === 'dev' && i + 1 < tokens.length) {
				dev = (tokens[++i] ?? '').split('@')[0]?.trim() ?? '';
				continue;
			}
			if (tok === 'proto' && i + 1 < tokens.length) {
				proto = (tokens[++i] ?? '').trim();
				continue;
			}
			if (tok === 'scope' && i + 1 < tokens.length) {
				scope = (tokens[++i] ?? '').trim();
				continue;
			}
			if (tok === 'metric' && i + 1 < tokens.length) {
				const n = Number(tokens[++i]);
				if (Number.isInteger(n) && n >= 0) metric = n;
				continue;
			}
			if (tok === 'src' && i + 1 < tokens.length) {
				src = normalizeIpAddress(tokens[++i]);
				continue;
			}
			if (tok === 'onlink') {
				onlink = true;
				continue;
			}
			if (tok === 'linkdown') {
				linkdown = true;
				continue;
			}
		}

		out.push({
			dst: parsedDst.networkCidr,
			gateway,
			dev,
			proto,
			scope,
			metric,
			src,
			onlink,
			linkdown,
			raw: line,
		});
	}
	return out;
}

/** 解析 `ip -4 -o addr show` 获取每个 OS 接口的全部 IPv4 CIDR。 */
export function parseIpAddrShowOutput(stdout: string): Map<string, string[]> {
	const byDev = new Map<string, string[]>();
	for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const m = /^\d+:\s+(\S+)\s+inet\s+(\d+\.\d+\.\d+\.\d+\/\d{1,2})\b/.exec(line);
		if (!m) continue;
		const dev = (m[1] ?? '').split('@')[0]?.trim() ?? '';
		const cidr = (m[2] ?? '').trim();
		if (!dev || dev === 'lo') continue;
		const list = byDev.get(dev) ?? [];
		if (!list.includes(cidr)) list.push(cidr);
		byDev.set(dev, list);
	}
	return byDev;
}

function collectFallbackInterfaceCidrs(deps?: MgmtRoutesDeps): Map<string, string[]> {
	const netIfsFn = deps?.networkInterfaces ?? deps?.probeDeps?.networkInterfaces ?? os.networkInterfaces;
	const byDev = new Map<string, string[]>();
	try {
		const map = netIfsFn() ?? {};
		for (const [ifname, addrs] of Object.entries(map)) {
			const clean = ifname.split('@')[0]?.trim() ?? '';
			if (!clean || clean === 'lo' || !addrs) continue;
			for (const info of addrs) {
				if (!info || info.internal) continue;
				const fam = String(info.family);
				if (fam !== 'IPv4' && fam !== '4') continue;
				const cidr = info.cidr?.trim();
				if (cidr && isValidIpv4(cidr.split('/')[0])) {
					const list = byDev.get(clean) ?? [];
					if (!list.includes(cidr)) list.push(cidr);
					byDev.set(clean, list);
				}
			}
		}
	} catch {
		// ignore
	}
	return byDev;
}

async function fetchKernelRoutesAndAddrs(deps?: MgmtRoutesDeps): Promise<{
	kernelRoutes: KernelIpv4Route[];
	ipv4sByDev: Map<string, string[]>;
}> {
	const platform = deps?.platform ?? process.platform;
	if (platform === 'win32' && !deps?.execFileAsync) {
		return { kernelRoutes: [], ipv4sByDev: collectFallbackInterfaceCidrs(deps) };
	}
	const execFn = deps?.execFileAsync ?? defaultExecFileAsync;
	const [routeRes, addrRes] = await Promise.all([
		execFn('ip', ['-4', 'route', 'show', 'table', 'main'], { timeout: DEFAULT_CMD_TIMEOUT_MS }).catch(() => ({
			stdout: '',
			stderr: '',
		})),
		execFn('ip', ['-4', '-o', 'addr', 'show'], { timeout: DEFAULT_CMD_TIMEOUT_MS }).catch(() => ({
			stdout: '',
			stderr: '',
		})),
	]);
	const kernelRoutes = parseIpRouteShowOutput(routeRes.stdout);
	const parsedAddrs = parseIpAddrShowOutput(addrRes.stdout);
	const ipv4sByDev = parsedAddrs.size > 0 ? parsedAddrs : collectFallbackInterfaceCidrs(deps);
	return { kernelRoutes, ipv4sByDev };
}

function isExcludedOsIfname(name: string): boolean {
	const lower = name.trim().toLowerCase();
	if (!lower || lower === 'lo') return true;
	return EXCLUDED_IFACE_PREFIXES.some((pfx) => lower.startsWith(pfx));
}

function readPersistedMgmtRoutesUnsafe(paths: Paths): MgmtRoutesFile {
	const filePath = resolveMgmtRoutesConfPath(paths);
	const obj = readJsonIfExists(filePath);
	const rawRoutes = Array.isArray((obj as { routes?: unknown } | null)?.routes)
		? ((obj as { routes: unknown[] }).routes)
		: [];
	const routes: ManagedMgmtRoute[] = [];
	const seenDst = new Set<string>();
	for (const item of rawRoutes) {
		if (!item || typeof item !== 'object') continue;
		const r = item as Record<string, unknown>;
		const parsedDst = parseIpv4CidrStrict(typeof r.dst === 'string' ? r.dst : '');
		if (!parsedDst.ok) continue;
		const gw = normalizeIpAddress(r.gateway);
		const dev = typeof r.dev === 'string' ? r.dev.trim() : '';
		if (!isValidIpv4(gw) || !dev || seenDst.has(parsedDst.cidr)) continue;
		seenDst.add(parsedDst.cidr);
		const metric =
			typeof r.metric === 'number' && Number.isInteger(r.metric) && r.metric >= 1 && r.metric <= MAX_METRIC
				? r.metric
				: null;
		const idRaw = typeof r.id === 'string' ? r.id.trim() : '';
		routes.push({
			id: idRaw || buildMgmtRouteId(parsedDst.cidr),
			family: 'ipv4',
			dst: parsedDst.cidr,
			gateway: gw,
			dev,
			pci: normalizePciId(r.pci),
			mac: typeof r.mac === 'string' ? r.mac.trim() : '',
			metric,
			onlink: Boolean(r.onlink),
			comment: typeof r.comment === 'string' ? r.comment.trim() : '',
			created_at: typeof r.created_at === 'string' && r.created_at.trim() ? r.created_at.trim() : new Date(0).toISOString(),
			updated_at: typeof r.updated_at === 'string' && r.updated_at.trim() ? r.updated_at.trim() : new Date(0).toISOString(),
		});
	}
	return {
		schema_version: 1,
		updated_at:
			typeof (obj as { updated_at?: unknown } | null)?.updated_at === 'string'
				? String((obj as { updated_at: string }).updated_at)
				: new Date(0).toISOString(),
		routes,
	};
}

function writeMgmtRoutesFile(paths: Paths, file: MgmtRoutesFile): void {
	const filePath = resolveMgmtRoutesConfPath(paths);
	writeJsonAtomic(filePath, file);
}

export function readMgmtRoutesFileText(paths: Paths): { path: string; exists: boolean; content: string } {
	const filePath = resolveMgmtRoutesConfPath(paths);
	try {
		if (!fs.existsSync(filePath)) {
			return {
				path: filePath,
				exists: false,
				content: JSON.stringify({ schema_version: 1, updated_at: null, routes: [] }, null, 2),
			};
		}
		return {
			path: filePath,
			exists: true,
			content: fs.readFileSync(filePath, 'utf-8'),
		};
	} catch {
		return { path: filePath, exists: false, content: '' };
	}
}

/**
 * 枚举白名单允许配置静态路由的 OS 管理接口：
 * - 必须是仍在 Linux 内核态的物理以太网口（driver != vfio-pci），或下追至少含 1 块 os_resident 物理口的 bridge/bond/VLAN；
 * - 排除 lo / vsw* / pimreg* / docker* / veth* / virbr* / tun* / tap*；
 * - 排除已纳入 state.os_nic_attach_pci 的业务口。
 */
export function listWhitelistedMgmtInterfaces(params: {
	osNics: OsNic[];
	pciNics: PciNic[];
	state: Record<string, unknown>;
	ipv4sByDev: Map<string, string[]>;
	managedRoutes: ManagedMgmtRoute[];
	sessionAccessDevs: string[];
	controlPlaneDevs: string[];
	probeDeps?: MgmtNicProbeDeps;
}): WhitelistOsIface[] {
	const attachSet = new Set<string>();
	if (Array.isArray(params.state.os_nic_attach_pci)) {
		for (const p of params.state.os_nic_attach_pci as unknown[]) {
			const norm = normalizePciId(p);
			if (norm) attachSet.add(norm);
		}
	}

	const accessSet = new Set(params.sessionAccessDevs);
	const cpSet = new Set(params.controlPlaneDevs);
	const routeBoundSet = new Set(params.managedRoutes.map((r) => r.dev));
	const readDriverFn = params.probeDeps?.readPciDriver;

	const out: WhitelistOsIface[] = [];
	for (const n of params.osNics) {
		const name = String(n?.name ?? '').trim();
		if (!name || isExcludedOsIfname(name)) continue;

		const directPci = normalizePciId(n.pci);
		if (directPci && attachSet.has(directPci)) continue;
		if (directPci && !isOsResidentPci(directPci, params.pciNics, readDriverFn)) continue;

		const backingPcis = resolveNetdevToPhysicalOsPcis(name, params.pciNics, params.probeDeps);
		if (backingPcis.length === 0) continue;
		if (backingPcis.some((p) => attachSet.has(p))) continue;

		const roleTags: WhitelistOsIface['role_tags'] = [];
		if (accessSet.has(name)) roleTags.push('access');
		if (cpSet.has(name)) roleTags.push('control_plane');
		if (routeBoundSet.has(name)) roleTags.push('route_bound');

		out.push({
			name,
			ipv4s: params.ipv4sByDev.get(name) ?? [],
			operstate: String(n.operstate ?? 'unknown').trim() || 'unknown',
			pci: directPci || backingPcis[0] || '',
			mac: String(n.mac ?? '').trim(),
			role_tags: roleTags,
		});
	}
	return out;
}

function classifyControllerRouteMode(
	hit: RouteProbeHit | null,
	kernelRoutes: KernelIpv4Route[],
): ControllerRouteMode {
	if (!hit || !hit.target) return 'unconfigured';
	if (!hit.ok) return 'none';
	const best = hit.resolvedIp ? findLongestPrefixMatchRoute(kernelRoutes, hit.resolvedIp) : null;
	if (!best) return 'other';
	if (best.proto === 'kernel' && (!best.scope || best.scope === 'link')) return 'direct';
	if (best.dst === '0.0.0.0/0') return 'default';
	if (isAdoptableStaticProto(best.proto)) return 'static';
	return 'other';
}

function buildControlPlaneSummary(
	routes: ControlPlaneRoutesResult,
	kernelRoutes: KernelIpv4Route[],
	reach: { sdnc_console: boolean | null; sdnc_csmctl: boolean | null } | null,
): ControlPlaneRouteSummary {
	return {
		sdnc_target: routes.sdnc?.target ?? null,
		sdnc_resolved_ip: routes.sdnc?.resolvedIp ?? null,
		sdnc_dev: routes.sdnc?.dev ?? null,
		sdnc_src: routes.sdnc?.src ?? '',
		sdnc_ok: Boolean(routes.sdnc?.ok),
		sdnc_route_mode: classifyControllerRouteMode(routes.sdnc, kernelRoutes),
		sdnc_reachable: reach ? reach.sdnc_console : null,
		csmctl_target: routes.csmctl?.target ?? null,
		csmctl_resolved_ip: routes.csmctl?.resolvedIp ?? null,
		csmctl_dev: routes.csmctl?.dev ?? null,
		csmctl_src: routes.csmctl?.src ?? '',
		csmctl_ok: Boolean(routes.csmctl?.ok),
		csmctl_route_mode: classifyControllerRouteMode(routes.csmctl, kernelRoutes),
		csmctl_reachable: reach ? reach.sdnc_csmctl : null,
	};
}

function resolveSessionAccessDevs(params: {
	requestLocalAddress?: string | null;
	pciNics: PciNic[];
	osNics: OsNic[];
	probeDeps?: MgmtNicProbeDeps;
}): string[] {
	const local = resolveLocalAddressToOsPcis(params.requestLocalAddress, params.pciNics, params.probeDeps);
	const devs = new Set(local.ifnames);
	for (const p of local.pcis) {
		for (const osNic of params.osNics) {
			if (normalizePciId(osNic.pci) === p && osNic.name) {
				devs.add(osNic.name);
			}
		}
	}
	return Array.from(devs);
}

function isIfaceOperDown(operstate: string): boolean {
	const s = String(operstate ?? '').trim().toLowerCase();
	return s === 'down' || s === 'lowerlayerdown' || s === 'notpresent' || s === 'dormant';
}

function isAdoptableStaticProto(proto: string): boolean {
	const p = String(proto ?? '').trim().toLowerCase();
	return p === '' || p === 'static' || p === 'boot';
}

function findMatchingKernelRoute(route: ManagedMgmtRoute, kernelRoutes: KernelIpv4Route[]): KernelIpv4Route | null {
	for (const k of kernelRoutes) {
		if (k.dst !== route.dst) continue;
		if (k.gateway !== route.gateway || k.dev !== route.dev) continue;
		if ((k.metric ?? 0) !== (route.metric ?? 0)) continue;
		if (k.onlink !== route.onlink) continue;
		return k;
	}
	return null;
}

function matchesAnyControlPlaneTarget(dst: string, cp: ControlPlaneRoutesResult): boolean {
	for (const hit of [cp.sdnc, cp.csmctl]) {
		if (hit?.resolvedIp && isValidIpv4(hit.resolvedIp) && cidrContainsIp(dst, hit.resolvedIp)) {
			return true;
		}
	}
	return false;
}

export async function getMgmtRoutesOverview(params?: {
	paths?: Paths;
	requestLocalAddress?: string | null;
	deps?: MgmtRoutesDeps;
}): Promise<{
	ok: true;
	config_path: string;
	routes: ManagedMgmtRouteView[];
	os_interfaces: WhitelistOsIface[];
	system_routes: SystemOsRouteView[];
	control_plane: ControlPlaneRouteSummary;
	warnings: string[];
}> {
	const paths = params?.paths ?? getPaths();
	const deps = params?.deps;
	const probeDeps = getEffectiveProbeDeps(deps);
	const state = loadState(paths) as Record<string, unknown>;
	const rolesConf = readNicRolesConf(paths);
	const pciNics = (deps?.listPciNicsDetailed ?? listPciNicsDetailed)({ rolesConf });
	const osNics = (deps?.listOsNics ?? listOsNics)();
	const stored = readPersistedMgmtRoutesUnsafe(paths);

	const [{ kernelRoutes, ipv4sByDev }, cpRoutes] = await Promise.all([
		fetchKernelRoutesAndAddrs(deps),
		resolveControlPlaneRoutes(paths, pciNics, probeDeps),
	]);

	const sessionAccessDevs = resolveSessionAccessDevs({
		requestLocalAddress: params?.requestLocalAddress,
		pciNics,
		osNics,
		probeDeps,
	});
	const cpDevs = Array.from(
		new Set([cpRoutes.sdnc?.dev, cpRoutes.csmctl?.dev].filter((x): x is string => Boolean(x))),
	);

	const osInterfaces = listWhitelistedMgmtInterfaces({
		osNics,
		pciNics,
		state,
		ipv4sByDev,
		managedRoutes: stored.routes,
		sessionAccessDevs,
		controlPlaneDevs: cpDevs,
		probeDeps,
	});
	const ifaceByName = new Map(osInterfaces.map((i) => [i.name, i]));
	const osNicByName = new Map(osNics.map((n) => [n.name, n]));

	const routes: ManagedMgmtRouteView[] = stored.routes.map((r) => {
		const k = findMatchingKernelRoute(r, kernelRoutes);
		const iface = ifaceByName.get(r.dev);
		const osNic = osNicByName.get(r.dev);
		let status: ManagedMgmtRouteView['status'] = 'missing';
		let statusDetail: string | undefined;

		if (!iface) {
			status = 'error';
			statusDetail = osNic ? '该接口已被业务面接管或不在管理白名单中' : `未找到 OS 接口 ${r.dev}`;
		} else if (k && k.linkdown) {
			status = 'iface_down';
			statusDetail = `内核标记接口 ${r.dev} 链路离线 (linkdown)`;
		} else if (k) {
			status = 'active';
		} else if (isIfaceOperDown(iface.operstate)) {
			status = 'iface_down';
			statusDetail = `接口 ${r.dev} 当前状态为 ${iface.operstate}`;
		} else {
			status = 'missing';
			const drifted = findKernelConflictRoute(r.dst, r.metric, kernelRoutes);
			statusDetail = drifted
				? `内核存在同网段但参数不一致的路由（${drifted.raw}），可点击「重新应用」覆盖恢复`
				: '尚未写入内核或已被外部删除，可点击「重新应用」恢复';
		}

		return {
			...r,
			in_kernel: Boolean(k),
			status,
			...(statusDetail ? { status_detail: statusDetail } : {}),
			matches_control_plane: matchesAnyControlPlaneTarget(r.dst, cpRoutes),
		};
	});

	const whitelistNames = new Set(osInterfaces.map((i) => i.name));
	const managedFingerprints = new Set(
		stored.routes.map((r) => `${r.dst}\t${r.gateway}\t${r.dev}\t${r.metric ?? ''}\t${r.onlink ? 1 : 0}`),
	);
	const systemRoutes = kernelRoutes.filter((k) => {
		if (!k.dev || !whitelistNames.has(k.dev)) return false;
		const fp = `${k.dst}\t${k.gateway}\t${k.dev}\t${k.metric ?? ''}\t${k.onlink ? 1 : 0}`;
		return !managedFingerprints.has(fp);
	});

	const warnings: string[] = [];
	if (routes.some((r) => r.status === 'missing')) {
		warnings.push('部分管理口静态路由未在内核生效，可点击「重新应用」补回');
	}

	const reach =
		deps?.serviceReachability ??
		(!deps?.probeDeps && !deps?.execFileAsync ? serviceReachabilityForStatus(paths) : null);

	return {
		ok: true,
		config_path: resolveMgmtRoutesConfPath(paths),
		routes,
		os_interfaces: osInterfaces,
		system_routes: systemRoutes,
		control_plane: buildControlPlaneSummary(cpRoutes, kernelRoutes, reach),
		warnings,
	};
}

function parseOptionalMetric(raw: unknown): number | null {
	if (raw === undefined || raw === null || raw === '') return null;
	const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
	if (!Number.isInteger(n) || n < 1 || n > MAX_METRIC) {
		throw new MgmtRouteError(`Metric 必须为 1 ~ ${MAX_METRIC} 之间的整数`);
	}
	return n;
}

function validateGatewayForIface(params: {
	gateway: string;
	dev: string;
	ifaceIpv4s: string[];
	allHostIpv4s: Set<string>;
}): string | null {
	const { gateway, dev, ifaceIpv4s, allHostIpv4s } = params;
	const gwInt = ipv4ToUint32(gateway);
	if (gwInt === null) {
		throw new MgmtRouteError('下一跳网关格式无效，请输入合法 IPv4 地址');
	}
	const reserved = findReservedCidrOverlap(gwInt, 32);
	if (reserved) {
		throw new MgmtRouteError(`下一跳网关不能落在保留地址段：${reserved}`);
	}
	if (allHostIpv4s.has(gateway)) {
		throw new MgmtRouteError(`下一跳网关 ${gateway} 不能是本机自身接口地址`);
	}

	let inDirectSubnet = false;
	for (const cidr of ifaceIpv4s) {
		const parsed = parseIpv4CidrLoose(cidr);
		if (!parsed) continue;
		if (parsed.prefix < 31 && (gwInt === parsed.networkInt || gwInt === parsed.broadcastInt)) {
			throw new MgmtRouteError(`下一跳网关 ${gateway} 不能是接口 ${dev} 子网（${cidr}）的网络地址或广播地址`);
		}
		if (((gwInt & parsed.maskInt) >>> 0) === parsed.networkInt) {
			inDirectSubnet = true;
		}
	}

	if (!inDirectSubnet) {
		return ifaceIpv4s.length === 0
			? `接口 ${dev} 当前暂无 IPv4 地址，已强制按 onlink 下发，请确认链路可达`
			: `下一跳网关 ${gateway} 不在接口 ${dev} 当前直连子网内，已强制按 onlink 下发，请确认链路可达`;
	}
	return null;
}

function findLongestPrefixMatchRoute(
	kernelRoutes: KernelIpv4Route[],
	targetIp: string,
): (KernelIpv4Route & { prefix: number }) | null {
	const targetInt = ipv4ToUint32(targetIp);
	if (targetInt === null) return null;

	let best: (KernelIpv4Route & { prefix: number }) | null = null;
	for (const k of kernelRoutes) {
		const parsed = parseIpv4CidrLoose(k.dst);
		if (!parsed) continue;
		if (((targetInt & parsed.maskInt) >>> 0) !== parsed.networkInt) continue;

		if (!best || parsed.prefix > best.prefix) {
			best = { ...k, prefix: parsed.prefix };
			continue;
		}
		if (parsed.prefix === best.prefix) {
			const kKernel = k.proto === 'kernel' ? 1 : 0;
			const bestKernel = best.proto === 'kernel' ? 1 : 0;
			if (kKernel > bestKernel || (kKernel === bestKernel && (k.metric ?? 0) < (best.metric ?? 0))) {
				best = { ...k, prefix: parsed.prefix };
			}
		}
	}
	return best;
}

function assertAntiLockoutForMutation(params: {
	dst: string;
	prefix: number;
	dev: string;
	requestRemoteAddress?: string | null;
	sessionAccessDevs: string[];
	ipv4sByDev: Map<string, string[]>;
	kernelRoutes: KernelIpv4Route[];
}): void {
	for (const k of params.kernelRoutes) {
		if (k.proto === 'kernel' && k.scope === 'link' && k.dst === params.dst) {
			throw new MgmtRouteError(`目的网段 ${params.dst} 与接口 ${k.dev} 的直连子网完全冲突，禁止覆盖`);
		}
	}

	const remoteIp = normalizeIpAddress(params.requestRemoteAddress);
	if (!remoteIp || !isValidIpv4(remoteIp) || isLoopbackIp(remoteIp)) return;
	if (!cidrContainsIp(params.dst, remoteIp)) return;

	const bestExisting = findLongestPrefixMatchRoute(params.kernelRoutes, remoteIp);
	const bestPrefix = bestExisting?.prefix ?? 0;
	// 若内核已有更明细（前缀更长）的路由命中当前客户端 IP，新增更宽泛聚合路由不会夺走现有回包路径
	if (params.prefix < bestPrefix) return;

	if (params.sessionAccessDevs.length > 0 && !params.sessionAccessDevs.includes(params.dev)) {
		throw new MgmtRouteError(
			`目的网段 ${params.dst} 包含您当前访问控制台的来源地址（${remoteIp}），跨接口（${params.dev}）重路由将导致 Web 页面断连`,
		);
	}

	if (bestExisting?.proto === 'kernel') {
		throw new MgmtRouteError(
			`目的网段 ${params.dst} 包含您当前直连访问控制台的来源地址（${remoteIp}），通过网关覆盖直连网段将导致 Web 页面断连`,
		);
	}
}

function assertAntiLockoutForDelete(params: {
	route: ManagedMgmtRoute;
	requestRemoteAddress?: string | null;
	kernelRoutes: KernelIpv4Route[];
}): void {
	const remoteIp = normalizeIpAddress(params.requestRemoteAddress);
	if (!remoteIp || !isValidIpv4(remoteIp) || isLoopbackIp(remoteIp)) return;
	if (!cidrContainsIp(params.route.dst, remoteIp)) return;

	const bestExisting = findLongestPrefixMatchRoute(params.kernelRoutes, remoteIp);
	if (
		bestExisting &&
		bestExisting.dst === params.route.dst &&
		bestExisting.dev === params.route.dev &&
		(bestExisting.metric ?? 0) === (params.route.metric ?? 0)
	) {
		throw new MgmtRouteError(
			`路由 ${params.route.dst} 当前正承载您访问控制台的远程连接（来源 ${remoteIp}），为防止断连失控已禁止通过页面直接删除`,
		);
	}
}

function buildIpRouteArgs(
	action: 'replace' | 'del',
	route: { dst: string; gateway: string; dev: string; metric: number | null; onlink: boolean },
): string[] {
	const args = ['-4', 'route', action, route.dst, 'via', route.gateway, 'dev', route.dev];
	if (route.metric !== null && route.metric > 0) {
		args.push('metric', String(route.metric));
	}
	if (action === 'replace') {
		if (route.onlink) args.push('onlink');
		args.push('proto', 'static');
	}
	return args;
}

function isRouteNotFoundError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return /no such process|rtnetlink answers: no such process|cannot find specified route|esrch/i.test(msg);
}

function validateAndNormalizeRouteInput(params: {
	input: MgmtRouteInput;
	whitelist: WhitelistOsIface[];
	ipv4sByDev: Map<string, string[]>;
	kernelRoutes: KernelIpv4Route[];
	sessionAccessDevs: string[];
	requestRemoteAddress?: string | null;
}): {
	dst: string;
	gateway: string;
	dev: string;
	iface: WhitelistOsIface;
	onlink: boolean;
	metric: number | null;
	comment: string;
	warnings: string[];
} {
	const parsedDst = parseIpv4CidrStrict(params.input.dst);
	if (!parsedDst.ok) {
		throw new MgmtRouteError(parsedDst.error, 400, { suggestedCidr: parsedDst.suggestedCidr });
	}
	const reservedLabel = findReservedCidrOverlap(parsedDst.networkInt, parsedDst.prefix);
	if (reservedLabel) {
		throw new MgmtRouteError(`目的网段不能落在或包含保留地址范围：${reservedLabel}`);
	}

	const dev = typeof params.input.dev === 'string' ? params.input.dev.trim() : '';
	if (!dev) {
		throw new MgmtRouteError('请选择 OS 管理出接口');
	}
	const iface = params.whitelist.find((x) => x.name === dev);
	if (!iface) {
		throw new MgmtRouteError(`接口 ${dev} 不在 OS 管理口白名单内，或已被业务数据面接管`);
	}

	const gateway = normalizeIpAddress(params.input.gateway);
	if (!isValidIpv4(gateway)) {
		throw new MgmtRouteError('请输入合法的 IPv4 下一跳网关');
	}
	// 管理口静态路由强制开启 onlink，避免运维在私有云跨网段/特殊网关掩码下难以判断选项
	const onlink = true;
	const metric = parseOptionalMetric(params.input.metric);
	const comment = typeof params.input.comment === 'string' ? params.input.comment.trim() : '';
	if (comment.length > MAX_COMMENT_LEN) {
		throw new MgmtRouteError(`备注长度不能超过 ${MAX_COMMENT_LEN} 个字符`);
	}

	const allHostIpv4s = new Set<string>();
	for (const cidrs of params.ipv4sByDev.values()) {
		for (const c of cidrs) {
			const ip = normalizeIpAddress(c);
			if (ip) allHostIpv4s.add(ip);
		}
	}
	const gwWarning = validateGatewayForIface({
		gateway,
		dev,
		ifaceIpv4s: iface.ipv4s,
		allHostIpv4s,
	});

	assertAntiLockoutForMutation({
		dst: parsedDst.cidr,
		prefix: parsedDst.prefix,
		dev,
		requestRemoteAddress: params.requestRemoteAddress,
		sessionAccessDevs: params.sessionAccessDevs,
		ipv4sByDev: params.ipv4sByDev,
		kernelRoutes: params.kernelRoutes,
	});

	return {
		dst: parsedDst.cidr,
		gateway,
		dev,
		iface,
		onlink,
		metric,
		comment,
		warnings: gwWarning ? [gwWarning] : [],
	};
}

function findKernelConflictRoute(
	dst: string,
	metric: number | null,
	kernelRoutes: KernelIpv4Route[],
): KernelIpv4Route | null {
	return kernelRoutes.find((k) => k.dst === dst && (k.metric ?? 0) === (metric ?? 0)) ?? null;
}

export async function createMgmtRoute(params: {
	paths?: Paths;
	input: MgmtRouteInput;
	requestLocalAddress?: string | null;
	requestRemoteAddress?: string | null;
	deps?: MgmtRoutesDeps;
}): Promise<{ ok: true; route: ManagedMgmtRoute; adopted: boolean; warnings?: string[] }> {
	return withMgmtRoutesLock(async () => {
		assertLinuxExecutionSupported(params.deps);
		const paths = params.paths ?? getPaths();
		const deps = params.deps;
		const probeDeps = getEffectiveProbeDeps(deps);
		const state = loadState(paths) as Record<string, unknown>;
		const rolesConf = readNicRolesConf(paths);
		const pciNics = (deps?.listPciNicsDetailed ?? listPciNicsDetailed)({ rolesConf });
		const osNics = (deps?.listOsNics ?? listOsNics)();
		const stored = readPersistedMgmtRoutesUnsafe(paths);
		const { kernelRoutes, ipv4sByDev } = await fetchKernelRoutesAndAddrs(deps);

		const sessionAccessDevs = resolveSessionAccessDevs({
			requestLocalAddress: params.requestLocalAddress,
			pciNics,
			osNics,
			probeDeps,
		});
		const whitelist = listWhitelistedMgmtInterfaces({
			osNics,
			pciNics,
			state,
			ipv4sByDev,
			managedRoutes: stored.routes,
			sessionAccessDevs,
			controlPlaneDevs: [],
			probeDeps,
		});

		const validated = validateAndNormalizeRouteInput({
			input: params.input,
			whitelist,
			ipv4sByDev,
			kernelRoutes,
			sessionAccessDevs,
			requestRemoteAddress: params.requestRemoteAddress,
		});

		if (stored.routes.some((r) => r.dst === validated.dst)) {
			throw new MgmtRouteError(`目的网段 ${validated.dst} 已在管理口静态路由列表中，请直接编辑原条目`);
		}

		const conflict = findKernelConflictRoute(validated.dst, validated.metric, kernelRoutes);
		if (conflict && !isAdoptableStaticProto(conflict.proto)) {
			throw new MgmtRouteError(
				`内核路由表中已存在目的网段 ${validated.dst} 的系统路由（proto ${conflict.proto}），禁止覆盖`,
			);
		}
		const adopted = Boolean(conflict && isAdoptableStaticProto(conflict.proto));

		const execFn = deps?.execFileAsync ?? defaultExecFileAsync;
		try {
			await execFn('ip', buildIpRouteArgs('replace', validated), { timeout: DEFAULT_CMD_TIMEOUT_MS });
		} catch (e) {
			throw new MgmtRouteError(
				`内核路由下发失败：${e instanceof Error ? e.message : String(e)}`,
				500,
			);
		}

		const nowIso = (deps?.now?.() ?? new Date()).toISOString();
		const newRoute: ManagedMgmtRoute = {
			id: buildMgmtRouteId(validated.dst),
			family: 'ipv4',
			dst: validated.dst,
			gateway: validated.gateway,
			dev: validated.dev,
			pci: validated.iface.pci,
			mac: validated.iface.mac,
			metric: validated.metric,
			onlink: validated.onlink,
			comment: validated.comment,
			created_at: nowIso,
			updated_at: nowIso,
		};

		const nextFile: MgmtRoutesFile = {
			schema_version: 1,
			updated_at: nowIso,
			routes: [...stored.routes, newRoute],
		};

		try {
			writeMgmtRoutesFile(paths, nextFile);
		} catch (e) {
			// 写盘失败时回滚刚写入的内核路由，保持内核与持久态一致
			if (conflict && conflict.gateway && conflict.dev) {
				await execFn('ip', buildIpRouteArgs('replace', conflict), { timeout: DEFAULT_CMD_TIMEOUT_MS }).catch(
					() => undefined,
				);
			} else {
				await execFn('ip', buildIpRouteArgs('del', validated), { timeout: DEFAULT_CMD_TIMEOUT_MS }).catch(
					() => undefined,
				);
			}
			throw new MgmtRouteError(`保存持久化文件失败：${e instanceof Error ? e.message : String(e)}`, 500);
		}

		return {
			ok: true,
			route: newRoute,
			adopted,
			...(validated.warnings.length > 0 ? { warnings: validated.warnings } : {}),
		};
	});
}

export async function updateMgmtRoute(params: {
	paths?: Paths;
	id: string;
	input: MgmtRouteInput;
	requestLocalAddress?: string | null;
	requestRemoteAddress?: string | null;
	deps?: MgmtRoutesDeps;
}): Promise<{ ok: true; route: ManagedMgmtRoute; adopted: boolean; warnings?: string[] }> {
	return withMgmtRoutesLock(async () => {
		assertLinuxExecutionSupported(params.deps);
		const paths = params.paths ?? getPaths();
		const deps = params.deps;
		const probeDeps = getEffectiveProbeDeps(deps);
		const stored = readPersistedMgmtRoutesUnsafe(paths);
		const targetIdx = stored.routes.findIndex((r) => r.id === params.id);
		if (targetIdx < 0) {
			throw new MgmtRouteError('未找到指定的管理口静态路由', 404);
		}
		const prev = stored.routes[targetIdx]!;

		const state = loadState(paths) as Record<string, unknown>;
		const rolesConf = readNicRolesConf(paths);
		const pciNics = (deps?.listPciNicsDetailed ?? listPciNicsDetailed)({ rolesConf });
		const osNics = (deps?.listOsNics ?? listOsNics)();
		const { kernelRoutes, ipv4sByDev } = await fetchKernelRoutesAndAddrs(deps);

		const sessionAccessDevs = resolveSessionAccessDevs({
			requestLocalAddress: params.requestLocalAddress,
			pciNics,
			osNics,
			probeDeps,
		});
		const whitelist = listWhitelistedMgmtInterfaces({
			osNics,
			pciNics,
			state,
			ipv4sByDev,
			managedRoutes: stored.routes,
			sessionAccessDevs,
			controlPlaneDevs: [],
			probeDeps,
		});

		const validated = validateAndNormalizeRouteInput({
			input: params.input,
			whitelist,
			ipv4sByDev,
			kernelRoutes,
			sessionAccessDevs,
			requestRemoteAddress: params.requestRemoteAddress,
		});

		if (stored.routes.some((r, idx) => idx !== targetIdx && r.dst === validated.dst)) {
			throw new MgmtRouteError(`目的网段 ${validated.dst} 与列表中另一条管理口静态路由重复`);
		}

		const sameFibKey = prev.dst === validated.dst && (prev.metric ?? 0) === (validated.metric ?? 0);
		const conflict = findKernelConflictRoute(validated.dst, validated.metric, kernelRoutes);
		if (!sameFibKey && conflict && !isAdoptableStaticProto(conflict.proto)) {
			throw new MgmtRouteError(
				`内核路由表中已存在目的网段 ${validated.dst} 的系统路由（proto ${conflict.proto}），禁止覆盖`,
			);
		}
		if (!sameFibKey) {
			assertAntiLockoutForDelete({
				route: prev,
				requestRemoteAddress: params.requestRemoteAddress,
				kernelRoutes,
			});
		}

		const execFn = deps?.execFileAsync ?? defaultExecFileAsync;
		const prevKernelMatched = findMatchingKernelRoute(prev, kernelRoutes);

		try {
			await execFn('ip', buildIpRouteArgs('replace', validated), { timeout: DEFAULT_CMD_TIMEOUT_MS });
		} catch (e) {
			throw new MgmtRouteError(
				`内核路由更新失败：${e instanceof Error ? e.message : String(e)}`,
				500,
			);
		}

		if (!sameFibKey) {
			try {
				await execFn('ip', buildIpRouteArgs('del', prev), { timeout: DEFAULT_CMD_TIMEOUT_MS });
			} catch (e) {
				if (!isRouteNotFoundError(e)) {
					await execFn('ip', buildIpRouteArgs('del', validated), { timeout: DEFAULT_CMD_TIMEOUT_MS }).catch(
						() => undefined,
					);
					throw new MgmtRouteError(
						`删除旧内核路由失败，已回滚修改：${e instanceof Error ? e.message : String(e)}`,
						500,
					);
				}
			}
		}

		const nowIso = (deps?.now?.() ?? new Date()).toISOString();
		const updatedRoute: ManagedMgmtRoute = {
			id: buildMgmtRouteId(validated.dst),
			family: 'ipv4',
			dst: validated.dst,
			gateway: validated.gateway,
			dev: validated.dev,
			pci: validated.iface.pci,
			mac: validated.iface.mac,
			metric: validated.metric,
			onlink: validated.onlink,
			comment: validated.comment,
			created_at: prev.created_at,
			updated_at: nowIso,
		};

		const nextRoutes = [...stored.routes];
		nextRoutes[targetIdx] = updatedRoute;
		const nextFile: MgmtRoutesFile = {
			schema_version: 1,
			updated_at: nowIso,
			routes: nextRoutes,
		};

		try {
			writeMgmtRoutesFile(paths, nextFile);
		} catch (e) {
			if (!sameFibKey) {
				await execFn('ip', buildIpRouteArgs('del', validated), { timeout: DEFAULT_CMD_TIMEOUT_MS }).catch(
					() => undefined,
				);
			}
			if (prevKernelMatched) {
				await execFn('ip', buildIpRouteArgs('replace', prev), { timeout: DEFAULT_CMD_TIMEOUT_MS }).catch(
					() => undefined,
				);
			}
			throw new MgmtRouteError(`保存持久化文件失败：${e instanceof Error ? e.message : String(e)}`, 500);
		}

		return {
			ok: true,
			route: updatedRoute,
			adopted: Boolean(!sameFibKey && conflict && isAdoptableStaticProto(conflict.proto)),
			...(validated.warnings.length > 0 ? { warnings: validated.warnings } : {}),
		};
	});
}

export async function deleteMgmtRoute(params: {
	paths?: Paths;
	id: string;
	requestLocalAddress?: string | null;
	requestRemoteAddress?: string | null;
	deps?: MgmtRoutesDeps;
}): Promise<{ ok: true; deleted: ManagedMgmtRoute }> {
	return withMgmtRoutesLock(async () => {
		assertLinuxExecutionSupported(params.deps);
		const paths = params.paths ?? getPaths();
		const deps = params.deps;
		const stored = readPersistedMgmtRoutesUnsafe(paths);
		const idx = stored.routes.findIndex((r) => r.id === params.id);
		if (idx < 0) {
			throw new MgmtRouteError('未找到指定的管理口静态路由', 404);
		}
		const target = stored.routes[idx]!;
		const { kernelRoutes } = await fetchKernelRoutesAndAddrs(deps);

		assertAntiLockoutForDelete({
			route: target,
			requestRemoteAddress: params.requestRemoteAddress,
			kernelRoutes,
		});

		const execFn = deps?.execFileAsync ?? defaultExecFileAsync;
		try {
			await execFn('ip', buildIpRouteArgs('del', target), { timeout: DEFAULT_CMD_TIMEOUT_MS });
		} catch (e) {
			if (!isRouteNotFoundError(e)) {
				throw new MgmtRouteError(
					`内核路由删除失败：${e instanceof Error ? e.message : String(e)}`,
					500,
				);
			}
		}

		const nowIso = (deps?.now?.() ?? new Date()).toISOString();
		const nextFile: MgmtRoutesFile = {
			schema_version: 1,
			updated_at: nowIso,
			routes: stored.routes.filter((_, i) => i !== idx),
		};
		try {
			writeMgmtRoutesFile(paths, nextFile);
		} catch (e) {
			await execFn('ip', buildIpRouteArgs('replace', target), { timeout: DEFAULT_CMD_TIMEOUT_MS }).catch(
				() => undefined,
			);
			throw new MgmtRouteError(`更新持久化文件失败：${e instanceof Error ? e.message : String(e)}`, 500);
		}

		return { ok: true, deleted: target };
	});
}

export type ReconcileMgmtRoutesResult = {
	ok: true;
	total: number;
	applied: number;
	skipped: number;
	skipped_not_ready: number;
	failed: number;
};

/** 对 `mgmt_routes.json` 做一次幂等对账补回；空文件或零条目时不触发任何外部命令。 */
export async function reconcileMgmtRoutes(params?: {
	paths?: Paths;
	deps?: MgmtRoutesDeps;
}): Promise<ReconcileMgmtRoutesResult> {
	return withMgmtRoutesLock(async () => {
		const paths = params?.paths ?? getPaths();
		const deps = params?.deps;
		const stored = readPersistedMgmtRoutesUnsafe(paths);
		if (stored.routes.length === 0) {
			return { ok: true, total: 0, applied: 0, skipped: 0, skipped_not_ready: 0, failed: 0 };
		}

		const platform = deps?.platform ?? process.platform;
		if (platform === 'win32' && !deps?.execFileAsync) {
			return {
				ok: true,
				total: stored.routes.length,
				applied: 0,
				skipped: stored.routes.length,
				skipped_not_ready: 0,
				failed: 0,
			};
		}

		const probeDeps = getEffectiveProbeDeps(deps);
		const state = loadState(paths) as Record<string, unknown>;
		const rolesConf = readNicRolesConf(paths);
		const pciNics = (deps?.listPciNicsDetailed ?? listPciNicsDetailed)({ rolesConf });
		const osNics = (deps?.listOsNics ?? listOsNics)();
		const { kernelRoutes, ipv4sByDev } = await fetchKernelRoutesAndAddrs(deps);

		const whitelist = listWhitelistedMgmtInterfaces({
			osNics,
			pciNics,
			state,
			ipv4sByDev,
			managedRoutes: stored.routes,
			sessionAccessDevs: [],
			controlPlaneDevs: [],
			probeDeps,
		});
		const ifaceByName = new Map(whitelist.map((i) => [i.name, i]));
		const execFn = deps?.execFileAsync ?? defaultExecFileAsync;
		const logFn = deps?.log ?? ((m: string) => console.log(m));
		const warnFn = deps?.warn ?? ((m: string) => console.warn(m));

		let applied = 0;
		let skipped = 0;
		let skippedNotReady = 0;
		let failed = 0;

		for (const route of stored.routes) {
			const matched = findMatchingKernelRoute(route, kernelRoutes);
			if (matched && !matched.linkdown) {
				skipped += 1;
				continue;
			}
			const iface = ifaceByName.get(route.dev);
			if (!iface) {
				failed += 1;
				warnFn(`[mgmt-routes] 跳过对账 ${route.dst} -> ${route.dev}：接口不在 OS 管理白名单内（可能已进入数据面）`);
				continue;
			}
			if (isIfaceOperDown(iface.operstate) || iface.ipv4s.length === 0) {
				skippedNotReady += 1;
				continue;
			}
			try {
				await execFn('ip', buildIpRouteArgs('replace', route), { timeout: DEFAULT_CMD_TIMEOUT_MS });
				applied += 1;
				logFn(`[mgmt-routes] auto-reconciled ${route.dst} via ${route.gateway} dev ${route.dev}${route.onlink ? ' onlink' : ''}`);
			} catch (e) {
				failed += 1;
				warnFn(`[mgmt-routes] 补回失败 ${route.dst} via ${route.gateway} dev ${route.dev}: ${e instanceof Error ? e.message : String(e)}`);
			}
		}

		return {
			ok: true,
			total: stored.routes.length,
			applied,
			skipped,
			skipped_not_ready: skippedNotReady,
			failed,
		};
	});
}

let periodicReconcileTimer: ReturnType<typeof setInterval> | null = null;
const BOOT_RETRY_DELAYS_MS = [3000, 10000, 30000];

/** 服务启动时立即恢复持久化管理口静态路由，并通过退避重试与 60s 周期巡检保证重启/DHCP 续租不丢失。 */
export function scheduleMgmtRoutesReconcile(opts?: {
	paths?: Paths;
	onRestored?: () => void;
}): void {
	const runOnce = async (source: string): Promise<ReconcileMgmtRoutesResult | null> => {
		try {
			const res = await reconcileMgmtRoutes({ paths: opts?.paths });
			if (res.applied > 0) {
				console.log(`[mgmt-routes] ${source}: restored ${res.applied}/${res.total} route(s)`);
				opts?.onRestored?.();
			}
			return res;
		} catch (e) {
			console.warn(`[mgmt-routes] ${source}:`, e instanceof Error ? e.message : String(e));
			return null;
		}
	};

	const runBootSequence = async () => {
		const first = await runOnce('boot');
		if (!first || first.total === 0) return;
		if (first.skipped_not_ready === 0 && first.failed === 0) {
			// 开机后延迟 10s 再兜底核验一次，防止 cloud-init / networkd 晚于服务启动刷新掉刚补回的路由
			await new Promise((resolve) => setTimeout(resolve, 10_000));
			await runOnce('boot-post-check');
			return;
		}
		for (const delayMs of BOOT_RETRY_DELAYS_MS) {
			await new Promise((resolve) => setTimeout(resolve, delayMs));
			const retryRes = await runOnce(`boot-retry-${delayMs}ms`);
			if (!retryRes || (retryRes.skipped_not_ready === 0 && retryRes.failed === 0)) break;
		}
	};

	void runBootSequence();

	const intervalSec = Number(process.env.MGMT_ROUTES_RECONCILE_INTERVAL_SEC ?? 60);
	if (periodicReconcileTimer) clearInterval(periodicReconcileTimer);
	if (Number.isFinite(intervalSec) && intervalSec > 0) {
		periodicReconcileTimer = setInterval(() => void runOnce('periodic'), intervalSec * 1000);
	}
}
