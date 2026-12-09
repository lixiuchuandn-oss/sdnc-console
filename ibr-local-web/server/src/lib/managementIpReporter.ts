/**
 * IBR 管理口 IP 上报 SDN Console：以设备 vr_uuid 自标识，不依赖用户登录令牌。
 */
import { httpRequestJson } from './httpsInsecure.js';
import { readSdncConsoleBase } from './sdncServiceConfig.js';
import { fetchVbrasInterfaceTelemetry, lookupVbrasTeleIp } from '../nicRolesSnapshot.js';
import { readNicIdentity } from '../services/network/nicIdentity.js';
import {
	getOsNicStateMap,
	getPaths,
	listAvailablePciNics,
	listPciNicsDetailed,
	loadState,
	normalizeVppCliIfname,
	readNicRolesConf,
	readVrcontrolString,
	readVrUuid,
	type Paths,
} from '../vrwizard.js';

export type ReportedNicEndpoint = {
	name: string;
	ipv4: string;
	ipv6: string;
};

export type ReportedNicIdentity = {
	wan: ReportedNicEndpoint;
	lan: ReportedNicEndpoint;
	wan_pci?: string | null;
	lan_pci?: string | null;
};

export type ManagementIpReportResult =
	| { ok: true; management_ip: string; remote: unknown }
	| { ok: false; skipped: true; reason: string; error: string }
	| { ok: false; error: string; httpStatus?: number };

const IPV4_CIDR_OR_ADDR_RE = /^\d+\.\d+\.\d+\.\d+(?:\/\d+)?$/;
const LINK_LOCAL_V6_RE = /^fe[89ab][0-9a-f]?:/i;

function cleanTelemetryToken(raw: unknown): string {
	const s = String(raw ?? '').trim();
	if (!s || s === '-' || s.includes('未初始化')) return '';
	return s;
}

/** 将遥测/快照中的混合地址串按 IPv4 / IPv6 拆开并过滤 fe80:: 链路本地地址 */
export function splitTelemetryAddresses(raw: unknown): { ipv4: string; ipv6: string } {
	const cleaned = cleanTelemetryToken(raw);
	if (!cleaned) return { ipv4: '', ipv6: '' };
	const v4: string[] = [];
	const v6: string[] = [];
	for (const token of cleaned.split(/[\s,;]+/)) {
		const item = token.trim();
		if (!item) continue;
		if (IPV4_CIDR_OR_ADDR_RE.test(item)) {
			v4.push(item);
			continue;
		}
		if (item.includes(':') && !LINK_LOCAL_V6_RE.test(item)) {
			v6.push(item);
		}
	}
	return { ipv4: v4.join(', '), ipv6: v6.join(', ') };
}

function buildReportedEndpointForPci(params: {
	pci: string | null;
	rolesConf: Record<string, unknown> | null;
	pciNicsDetailed: Array<{ pci: string; ifnames?: string[] }>;
	osNicState?: Record<string, { ipv4?: string }>;
	vbrasIfTele?: Map<string, { state: string; ip: string }> | null;
}): ReportedNicEndpoint {
	const pci = typeof params.pci === 'string' ? params.pci.trim() : '';
	if (!pci) return { name: '', ipv4: '', ipv6: '' };

	const roles = Array.isArray((params.rolesConf as { roles?: unknown } | null)?.roles)
		? ((params.rolesConf as { roles: unknown[] }).roles as Array<Record<string, unknown>>)
		: [];
	const row = roles.find((r) => r && typeof r === 'object' && String(r.pci ?? '').trim() === pci) ?? null;
	const attached = Boolean(row?.attached);
	const vbrasInfo =
		row && typeof row.vbras === 'object' && row.vbras !== null
			? (row.vbras as Record<string, unknown>)
			: null;
	const osInfo =
		row && typeof row.os === 'object' && row.os !== null
			? (row.os as Record<string, unknown>)
			: null;

	const vbrasNameRaw = typeof vbrasInfo?.name === 'string' ? vbrasInfo.name.trim() : '';
	if (attached && vbrasNameRaw) {
		const vppName = normalizeVppCliIfname(vbrasNameRaw) || vbrasNameRaw;
		const liveIp = lookupVbrasTeleIp(params.vbrasIfTele, vppName);
		const rawAddr = liveIp !== null ? liveIp : String(vbrasInfo?.ip ?? '');
		const addrs = splitTelemetryAddresses(rawAddr);
		return {
			name: vppName,
			ipv4: addrs.ipv4,
			ipv6: addrs.ipv6,
		};
	}

	const detailIfname = params.pciNicsDetailed.find((x) => x.pci === pci)?.ifnames?.[0] ?? '';
	const osName = (typeof osInfo?.name === 'string' ? osInfo.name.trim() : '') || detailIfname;
	const osStateIp = osName ? params.osNicState?.[osName]?.ipv4 ?? '' : '';
	const osRawIp = cleanTelemetryToken(osInfo?.ip) || cleanTelemetryToken(osStateIp);
	const addrs = splitTelemetryAddresses(osRawIp);
	return {
		name: osName,
		ipv4: addrs.ipv4,
		ipv6: addrs.ipv6,
	};
}

/** 纯数据拼装：从 state 身份 + nic_roles + VPP 接口遥测生成轻量 WAN/LAN 身份 */
export function buildReportedNicIdentityFromData(params: {
	wanPci: string | null;
	lanPci: string | null;
	rolesConf: Record<string, unknown> | null;
	pciNicsDetailed: Array<{ pci: string; ifnames?: string[] }>;
	osNicState?: Record<string, { ipv4?: string }>;
	vbrasIfTele?: Map<string, { state: string; ip: string }> | null;
}): ReportedNicIdentity | null {
	const wanPci = typeof params.wanPci === 'string' ? params.wanPci.trim() || null : null;
	const lanPci = typeof params.lanPci === 'string' ? params.lanPci.trim() || null : null;
	if (!wanPci && !lanPci) return null;

	const wan = buildReportedEndpointForPci({
		pci: wanPci,
		rolesConf: params.rolesConf,
		pciNicsDetailed: params.pciNicsDetailed,
		osNicState: params.osNicState,
		vbrasIfTele: params.vbrasIfTele,
	});
	const lan = buildReportedEndpointForPci({
		pci: lanPci,
		rolesConf: params.rolesConf,
		pciNicsDetailed: params.pciNicsDetailed,
		osNicState: params.osNicState,
		vbrasIfTele: params.vbrasIfTele,
	});

	if (!wan.name && !wan.ipv4 && !wan.ipv6 && !lan.name && !lan.ipv4 && !lan.ipv6) {
		return null;
	}
	return {
		wan,
		lan,
		wan_pci: wanPci,
		lan_pci: lanPci,
	};
}

/** 从本机状态和 VPP 遥测解析轻量的 WAN/LAN 身份（不触发 CPU 采样与 systemctl） */
export async function resolveReportedNicIdentity(paths: Paths): Promise<ReportedNicIdentity | null> {
	try {
		const state = loadState(paths) as Record<string, unknown>;
		const id = readNicIdentity(state);
		if (!id.wanPci && !id.lanPci) return null;
		const rolesConf = readNicRolesConf(paths) as Record<string, unknown> | null;
		const pciNicsDetailed = listPciNicsDetailed({ rolesConf });
		const osNicState = getOsNicStateMap();
		const vbrasIfTele = await fetchVbrasInterfaceTelemetry(paths).catch(() => null);
		return buildReportedNicIdentityFromData({
			wanPci: id.wanPci,
			lanPci: id.lanPci,
			rolesConf,
			pciNicsDetailed,
			osNicState,
			vbrasIfTele,
		});
	} catch {
		return null;
	}
}

/** 管理口 IPv4（无掩码）：mgmt = 第一块 PCI 网卡对应的 OS 接口 */
export function resolveMgmtIpv4(paths: Paths): string {
	try {
		const rolesConf = readNicRolesConf(paths);
		const detailed = listPciNicsDetailed({ rolesConf });
		const pcis = detailed.length > 0 ? detailed.map((x) => x.pci) : listAvailablePciNics({ rolesConf });
		const mgmtPci = pcis[0] ?? '';
		const stateMap = getOsNicStateMap();
		let ip = '';
		if (mgmtPci) {
			const mgmtIfnames = detailed.find((x) => x.pci === mgmtPci)?.ifnames ?? [];
			for (const ifname of mgmtIfnames) {
				const v = stateMap[ifname]?.ipv4?.trim();
				if (v) {
					ip = v;
					break;
				}
			}
			if (!ip) {
				for (const st of Object.values(stateMap)) {
					if (st.pci === mgmtPci && st.ipv4?.trim()) {
						ip = st.ipv4.trim();
						break;
					}
				}
			}
		}
		if (!ip) {
			for (const st of Object.values(stateMap)) {
				if (st.ipv4?.trim()) {
					ip = st.ipv4.trim();
					break;
				}
			}
		}
		return ip.split('/')[0]?.trim() ?? '';
	} catch {
		return '';
	}
}

function readReportSecret(paths: Paths): string {
	const fromConf = readVrcontrolString(paths, 'sdnc_management_report_secret')?.trim();
	if (fromConf) return fromConf;
	return process.env.SDNC_MANAGEMENT_REPORT_SECRET?.trim() ?? '';
}

/** 向 SDN Console 上报管理口与轻量 WAN/LAN 身份（设备公开接口，无需 Bearer token） */
export async function reportManagementIpToSdnc(opts?: {
	managementIp?: string;
	nicIdentity?: ReportedNicIdentity | null;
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
	const managementIp = (opts?.managementIp?.trim() || resolveMgmtIpv4(paths)).split('/')[0]?.trim() ?? '';
	if (!managementIp) {
		return {
			ok: false,
			skipped: true,
			reason: 'missing_management_ip',
			error: '未能识别管理口 IP，请先完成网卡配置',
		};
	}

	const nicIdentity =
		opts && 'nicIdentity' in opts ? opts.nicIdentity ?? null : await resolveReportedNicIdentity(paths);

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
	if (nicIdentity) body.nic_identity = nicIdentity;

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
let lastReportedNicFingerprint = '';

/** 周期心跳可跳过「同一 uuid + 同一 IP + 同一 NIC 身份」；身份保存 / 启动 / 删实例清 finish / 网卡变更必须实报。 */
export function shouldSkipDuplicateManagementIpReport(opts: {
	label: string;
	uuid: string;
	ip: string;
	lastUuid: string;
	lastIp: string;
	nicFingerprint?: string;
	lastNicFingerprint?: string;
}): boolean {
	if (!opts.ip) return true;
	if (
		opts.label === 'startup' ||
		opts.label === 'identity-save' ||
		opts.label === 'kick' ||
		opts.label === 'delete-clear-finish' ||
		opts.label === 'nic-apply'
	) {
		return false;
	}
	return (
		Boolean(opts.lastIp) &&
		opts.ip === opts.lastIp &&
		opts.uuid === opts.lastUuid &&
		(opts.nicFingerprint ?? '') === (opts.lastNicFingerprint ?? '')
	);
}

/** 出厂清空 uuid 后必须忘掉上次成功上报，否则新 uuid 会因 IP 未变被跳过。 */
export function invalidateManagementIpReportCache(): void {
	lastReportedIp = '';
	lastReportedUuid = '';
	lastReportedNicFingerprint = '';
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
		const ip = resolveMgmtIpv4(paths);
		const uuid = readVrUuid(paths).trim();
		const nicIdentity = ip ? await resolveReportedNicIdentity(paths) : null;
		const nicFingerprint = nicIdentity ? JSON.stringify(nicIdentity) : '';
		if (
			shouldSkipDuplicateManagementIpReport({
				label,
				uuid,
				ip,
				lastUuid: lastReportedUuid,
				lastIp: lastReportedIp,
				nicFingerprint,
				lastNicFingerprint: lastReportedNicFingerprint,
			})
		) {
			return;
		}
		const result = await reportManagementIpToSdnc({
			managementIp: ip || undefined,
			nicIdentity,
			paths,
		});
		if (result.ok) {
			lastReportedIp = result.management_ip;
			lastReportedUuid = uuid;
			lastReportedNicFingerprint = nicFingerprint;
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

/** 身份保存 / 出厂 / 删实例清 finish 后立刻补报，不等 5 分钟心跳。 */
export function kickManagementIpReport(label = 'kick'): void {
	void runManagementIpReportTick(label);
}

/** 启动后延迟上报 + 可选周期心跳（管理口或 uuid 变更时重报） */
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
