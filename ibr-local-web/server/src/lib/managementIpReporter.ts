/**
 * IBR 管理口 IP 上报 SDN Console：以设备 vr_uuid 自标识，不依赖用户登录令牌。
 * 回归单一职责：仅上报 vr_uuid + management_ip（不再上报 nic_identity）。
 */
import { httpRequestJson } from './httpsInsecure.js';
import { readSdncConsoleBase } from './sdncServiceConfig.js';
import {
	findOsIpv4ForPci,
	isLoopbackIp,
	isOsResidentPci,
	isValidIpv4,
	normalizeIpAddress,
	resolveControlPlaneRoutes,
	resolveNetdevToPhysicalOsPcis,
	runDefaultRouteProbe,
	type ControlPlaneRoutesResult,
	type MgmtNicProbeDeps,
} from '../services/network/mgmtNicResolver.js';
import { listOsPhysicalEthernetPcis, readNicIdentity } from '../services/network/nicIdentity.js';
import {
	getOsNicStateMap,
	getPaths,
	listPciNicsDetailed,
	loadState,
	readNicRolesConf,
	readVrcontrolString,
	readVrUuid,
	type JsonObject,
	type Paths,
	type PciNic,
} from '../vrwizard.js';

export type ManagementIpReportResult =
	| { ok: true; management_ip: string; remote: unknown }
	| { ok: false; skipped: true; reason: string; error: string }
	| { ok: false; error: string; httpStatus?: number };

export type ResolvedMgmtIpv4Source =
	| 'override'
	| 'route_sdnc'
	| 'route_csmctl'
	| 'mgmt_pci'
	| 'default_route'
	| 'os_phys'
	| 'none';

export type ResolvedMgmtIpv4Detail = {
	ip: string;
	source: ResolvedMgmtIpv4Source;
	dev?: string | null;
	pci?: string | null;
};

export type ResolveMgmtIpv4Deps = {
	state?: Record<string, unknown>;
	rolesConf?: JsonObject | null;
	pciNicsDetailed?: PciNic[];
	osNicState?: Record<string, { ipv4?: string; pci?: string }>;
	controlPlaneRoutes?: ControlPlaneRoutesResult;
	env?: Record<string, string | undefined>;
	overrideIp?: string | null;
	probeDeps?: MgmtNicProbeDeps;
};

/** 读取显式管理 IP 覆盖开关（仅配置/环境变量：`vrcontrol.conf` 的 `management_ip_override` 或 `MANAGEMENT_IP_OVERRIDE`）。 */
export function readManagementIpOverride(
	paths: Paths,
	env: Record<string, string | undefined> = process.env,
): string {
	const fromConf = readVrcontrolString(paths, 'management_ip_override')?.trim() ?? '';
	const fromEnv = env.MANAGEMENT_IP_OVERRIDE?.trim() ?? '';
	const raw = fromConf || fromEnv;
	if (!raw) return '';
	const norm = normalizeIpAddress(raw);
	if (!isValidIpv4(norm) || isLoopbackIp(norm)) {
		console.warn(`[mgmt-ip-report] 忽略无效或回环的 management_ip_override 配置: ${raw}`);
		return '';
	}
	return norm;
}

/**
 * 解析上报给 SDN Console 的管理口 IPv4（无掩码，确定性优先级；禁用含 vfio-pci 的全量 pcis[0]）：
 * 1) 显式覆盖开关（vrcontrol.conf management_ip_override / env MANAGEMENT_IP_OVERRIDE）
 * 2) 去往 SDN Console（次之 CSMCTL）的内核路由事实 `ip route get` 源地址（校验 dev 落回 os_resident）
 * 3) 已落盘的访问口 `state.mgmt_pci` 对应 OS IPv4
 * 4) 安全兜底：默认路由所在 os_resident OS 口 → `listOsPhysicalEthernetPcis()[0]`
 */
export async function resolveMgmtIpv4Detailed(
	paths: Paths,
	deps?: ResolveMgmtIpv4Deps,
): Promise<ResolvedMgmtIpv4Detail> {
	try {
		if (deps?.overrideIp !== undefined) {
			const rawOverride = String(deps.overrideIp ?? '').trim();
			if (rawOverride) {
				const norm = normalizeIpAddress(rawOverride);
				if (isValidIpv4(norm) && !isLoopbackIp(norm)) return { ip: norm, source: 'override', pci: null };
				console.warn(`[mgmt-ip-report] 忽略无效或回环的 overrideIp: ${rawOverride}`);
			}
		} else {
			const overrideIp = readManagementIpOverride(paths, deps?.env);
			if (overrideIp) return { ip: overrideIp, source: 'override', pci: null };
		}

		const rolesConf = deps?.rolesConf !== undefined ? deps.rolesConf : readNicRolesConf(paths);
		const pciNicsDetailed = deps?.pciNicsDetailed ?? listPciNicsDetailed({ rolesConf });
		const osNicState = deps?.osNicState ?? getOsNicStateMap();
		const readDriverFn = deps?.probeDeps?.readPciDriver;

		const routes =
			deps?.controlPlaneRoutes ?? (await resolveControlPlaneRoutes(paths, pciNicsDetailed, deps?.probeDeps));
		for (const [source, hit] of [
			['route_sdnc', routes.sdnc],
			['route_csmctl', routes.csmctl],
		] as const) {
			if (!hit?.ok || !hit.dev) continue;
			const srcV4 = normalizeIpAddress(hit.src);
			const devV4 = normalizeIpAddress(osNicState[hit.dev]?.ipv4);
			const candidate =
				isValidIpv4(srcV4) && !isLoopbackIp(srcV4)
					? srcV4
					: isValidIpv4(devV4) && !isLoopbackIp(devV4)
						? devV4
						: '';
			if (candidate) {
				return {
					ip: candidate,
					source,
					dev: hit.dev,
					pci: hit.pcis[0] ?? null,
				};
			}
		}

		const state = deps?.state ?? (loadState(paths) as Record<string, unknown>);
		const mgmtPci = readNicIdentity(state).mgmtPci;
		if (mgmtPci && isOsResidentPci(mgmtPci, pciNicsDetailed, readDriverFn)) {
			const ip = findOsIpv4ForPci(mgmtPci, pciNicsDetailed, osNicState, deps?.probeDeps);
			if (ip) return { ip, source: 'mgmt_pci', pci: mgmtPci };
		}

		const defaultRoute = await runDefaultRouteProbe(deps?.probeDeps?.timeoutMs, deps?.probeDeps);
		if (defaultRoute) {
			const defPcis = resolveNetdevToPhysicalOsPcis(defaultRoute.dev, pciNicsDetailed, deps?.probeDeps);
			if (defPcis.length > 0) {
				const srcV4 = normalizeIpAddress(defaultRoute.src);
				const devV4 = normalizeIpAddress(osNicState[defaultRoute.dev]?.ipv4);
				const cand =
					(isValidIpv4(srcV4) && !isLoopbackIp(srcV4) ? srcV4 : '') ||
					(isValidIpv4(devV4) && !isLoopbackIp(devV4) ? devV4 : '') ||
					findOsIpv4ForPci(defPcis[0]!, pciNicsDetailed, osNicState, deps?.probeDeps);
				if (isValidIpv4(cand) && !isLoopbackIp(cand)) {
					return { ip: cand, source: 'default_route', dev: defaultRoute.dev, pci: defPcis[0] ?? null };
				}
			}
		}

		const osPhysPcis = listOsPhysicalEthernetPcis(pciNicsDetailed, readDriverFn);
		for (const pci of osPhysPcis) {
			const ip = findOsIpv4ForPci(pci, pciNicsDetailed, osNicState, deps?.probeDeps);
			if (ip) return { ip, source: 'os_phys', pci };
		}

		return { ip: '', source: 'none', pci: null };
	} catch {
		return { ip: '', source: 'none', pci: null };
	}
}

export async function resolveMgmtIpv4(paths: Paths, deps?: ResolveMgmtIpv4Deps): Promise<string> {
	const detail = await resolveMgmtIpv4Detailed(paths, deps);
	return detail.ip;
}

function readReportSecret(paths: Paths): string {
	const fromConf = readVrcontrolString(paths, 'sdnc_management_report_secret')?.trim();
	if (fromConf) return fromConf;
	return process.env.SDNC_MANAGEMENT_REPORT_SECRET?.trim() ?? '';
}

/** 向 SDN Console 上报管理口 IP（设备公开接口，无需 Bearer token）。 */
export async function reportManagementIpToSdnc(opts?: {
	managementIp?: string;
	paths?: Paths;
}): Promise<ManagementIpReportResult> {
	const paths = opts?.paths ?? getPaths();
	const base = readSdncConsoleBase(paths);
	if (!base) {
		return {
			ok: false,
			skipped: true,
			reason: 'missing_sdnc_console_base',
			error: '未配置 SDN Console 地址',
		};
	}
	const vrUuid = readVrUuid(paths).trim();
	if (!vrUuid) {
		return {
			ok: false,
			skipped: true,
			reason: 'missing_vr_uuid',
			error: 'registervr.conf 缺少 vr uuid',
		};
	}
	const managementIp = (opts?.managementIp?.trim() || (await resolveMgmtIpv4(paths))).split('/')[0]?.trim() ?? '';
	if (!managementIp) {
		return {
			ok: false,
			skipped: true,
			reason: 'missing_management_ip',
			error: '未能识别管理口 IP，请先完成网卡配置',
		};
	}

	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		'User-Agent': 'VRConsole/2.0',
	};
	const reportSecret = readReportSecret(paths);
	if (reportSecret) {
		headers['X-IBR-Report-Secret'] = reportSecret;
	}

	const url = `${base.replace(/\/+$/, '')}/api/public/vr-config/report-management-ip`;
	const body: Record<string, unknown> = { vr_uuid: vrUuid, management_ip: managementIp };
	if (reportSecret) body.report_secret = reportSecret;

	const r0 = await httpRequestJson(url, 'POST', headers, JSON.stringify(body));
	if (r0.status < 200 || r0.status >= 300) {
		const j = r0.json as Record<string, unknown> | undefined;
		const msg = String(j?.message ?? j?.error ?? '').trim() || `SDN Console 返回 HTTP ${r0.status}`;
		return { ok: false, error: msg, httpStatus: r0.status };
	}
	return { ok: true, management_ip: managementIp, remote: r0.json ?? null };
}

let reportTimer: ReturnType<typeof setInterval> | null = null;
let pendingTimer: ReturnType<typeof setInterval> | null = null;
let lastReportedIp = '';
let lastReportedUuid = '';

export function shouldSkipDuplicateManagementIpReport(opts: {
	label: string;
	uuid: string;
	ip: string;
	lastUuid: string;
	lastIp: string;
}): boolean {
	if (!opts.ip) return true;
	if (
		opts.label === 'startup' ||
		opts.label === 'identity-save' ||
		opts.label === 'sdnc-config-save' ||
		opts.label === 'mgmt-route-change' ||
		opts.label === 'kick' ||
		opts.label === 'delete-clear-finish' ||
		opts.label === 'nic-apply'
	) {
		return false;
	}
	return Boolean(opts.lastIp) && opts.ip === opts.lastIp && opts.uuid === opts.lastUuid;
}

export function invalidateManagementIpReportCache(): void {
	lastReportedIp = '';
	lastReportedUuid = '';
}

function stopPendingRetry(): void {
	if (pendingTimer) {
		clearInterval(pendingTimer);
		pendingTimer = null;
	}
}

function ensurePendingRetry(): void {
	if (pendingTimer) return;
	const pendingMs = Number(process.env.MANAGEMENT_IP_REPORT_PENDING_MS ?? 10000);
	if (!Number.isFinite(pendingMs) || pendingMs <= 0) return;
	pendingTimer = setInterval(() => void runManagementIpReportTick('pending'), pendingMs);
}

async function runManagementIpReportTick(label: string): Promise<void> {
	try {
		const paths = getPaths();
		const ip = await resolveMgmtIpv4(paths);
		const uuid = readVrUuid(paths).trim();
		if (
			shouldSkipDuplicateManagementIpReport({
				label,
				uuid,
				ip,
				lastUuid: lastReportedUuid,
				lastIp: lastReportedIp,
			})
		) {
			return;
		}
		const result = await reportManagementIpToSdnc({
			managementIp: ip || undefined,
			paths,
		});
		if (result.ok) {
			lastReportedIp = result.management_ip;
			lastReportedUuid = uuid;
			stopPendingRetry();
			console.log(`[mgmt-ip-report] ${label}: ${result.management_ip} → SDN Console OK`);
			return;
		}
		if ('skipped' in result && result.skipped) {
			console.log(`[mgmt-ip-report] ${label}: skipped (${result.reason})`);
			if (result.reason === 'missing_vr_uuid' || result.reason === 'missing_sdnc_console_base') {
				ensurePendingRetry();
			}
			return;
		}
		console.warn(`[mgmt-ip-report] ${label}: ${result.error}`);
		ensurePendingRetry();
	} catch (e) {
		console.warn('[mgmt-ip-report]', e instanceof Error ? e.message : String(e));
		ensurePendingRetry();
	}
}

export function kickManagementIpReport(label = 'kick'): void {
	void runManagementIpReportTick(label);
}

export function scheduleManagementIpReporting(): void {
	const intervalSec = Number(process.env.MANAGEMENT_IP_REPORT_INTERVAL_SEC ?? 300);
	const startupDelayMs = Number(process.env.MANAGEMENT_IP_REPORT_STARTUP_DELAY_MS ?? 8000);

	setTimeout(
		() => void runManagementIpReportTick('startup'),
		Number.isFinite(startupDelayMs) && startupDelayMs >= 0 ? startupDelayMs : 8000,
	);

	if (reportTimer) clearInterval(reportTimer);
	if (Number.isFinite(intervalSec) && intervalSec > 0) {
		reportTimer = setInterval(() => void runManagementIpReportTick('interval'), intervalSec * 1000);
	}
}
