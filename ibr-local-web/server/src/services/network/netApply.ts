/**
 * 网卡快照同步与统一业务口池 IP/DHCP/默认路由配置应用（clish，与 agent Lua 一致）。
 * 不再区分 WAN/LAN 与辅助口，无数量截断。
 */
import { isCidr, isIpv4, isIpv6Cidr, pciToVbrasIfname, splitIpFamilyFields } from '../../routes/api/helpers.js';
import type { Paths } from '../../vrwizard.js';
import {
	buildNicRolesSnapshot,
	computeNicsInitialized,
	getPaths,
	listAvailablePciNics,
	listPciNicsDetailed,
	loadState,
	nicRolesSnapshotNeedsRefresh,
	readNicRolesConf,
	writeNicRolesConf,
	type JsonObject,
} from '../../vrwizard.js';
import { runClishStdin } from '../forwarding/clishCsm.js';
import { pokeMonitoringAgent } from '../forwarding/forwardingExtended.js';
import {
	applyDefaultRouteVia,
	applyPhysicalInterfaceDhcp,
	applyPhysicalInterfaceIpv4,
	applyPhysicalInterfaceIpv6,
	clearPhysicalInterfaceAddresses,
	clearPhysicalInterfaceDhcp,
	parseRunningInterfaceModesAndGateway,
} from './interfaceClishApply.js';
import { readNicIdentity } from './nicIdentity.js';
import { detectControllerBakFiles } from './nicPoolOccupation.js';

export type { Paths };

/** 权威业务口池清单：优先 state.os_nic_attach_pci；缺失时才回落 nic_roles 中 attached 行。 */
export function resolveOsNicAttachPci(state: JsonObject, rolesConf: JsonObject | null): string[] {
	if (Array.isArray(state.os_nic_attach_pci)) {
		return (state.os_nic_attach_pci as unknown[])
			.map((x) => (typeof x === 'string' ? x.trim() : ''))
			.filter(Boolean);
	}
	if (rolesConf && typeof rolesConf === 'object') {
		const arr = Array.isArray((rolesConf as { roles?: unknown }).roles)
			? ((rolesConf as { roles?: unknown[] }).roles ?? [])
			: [];
		const fromRows = arr
			.filter(
				(row) =>
					row &&
					typeof row === 'object' &&
					(row as { attached?: boolean }).attached === true &&
					typeof (row as { pci?: unknown }).pci === 'string',
			)
			.map((row) => String((row as { pci: string }).pci).trim())
			.filter(Boolean);
		return Array.from(new Set(fromRows));
	}
	return [];
}

let syncNicRolesSnapshotInFlight: Promise<void> | null = null;

export async function syncNicRolesSnapshotDeduped(
	paths: Paths,
	logs: string[],
	existingOverride?: Record<string, unknown> | null,
): Promise<void> {
	if (syncNicRolesSnapshotInFlight) {
		await syncNicRolesSnapshotInFlight;
		return;
	}
	syncNicRolesSnapshotInFlight = syncNicRolesSnapshot(paths, logs, existingOverride).finally(() => {
		syncNicRolesSnapshotInFlight = null;
	});
	await syncNicRolesSnapshotInFlight;
}

export async function ensureNicRolesSnapshotFresh(
	paths: Paths,
	opts: {
		pcis: string[];
		attachPci: string[];
		vbrasIfTele?: Map<string, { state: string; ip: string }> | null;
		force?: boolean;
	},
): Promise<{ synced: boolean; rolesConf: JsonObject | null }> {
	let rolesConf = readNicRolesConf(paths);
	const needs =
		Boolean(opts.force) ||
		nicRolesSnapshotNeedsRefresh(rolesConf, {
			pcis: opts.pcis,
			attachPci: opts.attachPci,
			vbrasIfTele: opts.vbrasIfTele,
		});
	if (!needs) return { synced: false, rolesConf };

	const logs: string[] = [];
	await syncNicRolesSnapshotDeduped(paths, logs);
	rolesConf = readNicRolesConf(paths);
	return { synced: true, rolesConf };
}

export async function syncNicRolesSnapshot(
	paths: Paths,
	logs: string[],
	existingOverride?: Record<string, unknown> | null,
): Promise<void> {
	try {
		const state = loadState(paths);
		const rolesFromDisk = readNicRolesConf(paths);
		const rolesConf =
			existingOverride != null && typeof existingOverride === 'object' && !Array.isArray(existingOverride)
				? existingOverride
				: rolesFromDisk;

		const pciNicsDetailed = listPciNicsDetailed({ rolesConf: rolesConf ?? rolesFromDisk });
		const pcis =
			pciNicsDetailed.length > 0
				? pciNicsDetailed.map((x) => x.pci)
				: listAvailablePciNics({ rolesConf: rolesConf ?? rolesFromDisk });
		if (pcis.length === 0) {
			logs.push('网卡快照未执行：未发现 PCI 网卡');
			return;
		}

		const stateRec = state as Record<string, unknown>;
		const attachPci = resolveOsNicAttachPci(stateRec as JsonObject, rolesConf ?? rolesFromDisk);
		const identity = readNicIdentity(stateRec);
		const existingForBuild =
			rolesConf && typeof rolesConf === 'object' && !Array.isArray(rolesConf)
				? rolesConf
				: ({ roles: [] } as JsonObject);

		const snapshot = await buildNicRolesSnapshot({
			pcis,
			attachPci,
			identity,
			existing: existingForBuild,
			pciDetails: pciNicsDetailed.length > 0 ? pciNicsDetailed : null,
			paths,
		});
		writeNicRolesConf(paths, snapshot as JsonObject);
		logs.push('已同步网卡快照（nic_roles.conf，含 vbras 实时接口地址）');
	} catch (e) {
		logs.push(`网卡快照同步失败：${e instanceof Error ? e.message : String(e)}`);
	}
}

function vbrasFamilyCidrs(vbras: Record<string, unknown> | null | undefined, family: 'v4' | 'v6'): string {
	const ip = typeof vbras?.ip === 'string' ? vbras.ip : '';
	const ipv6 = typeof vbras?.ipv6 === 'string' ? vbras.ipv6 : '';
	const a = splitIpFamilyFields(ip);
	const b = splitIpFamilyFields(ipv6);
	const list = family === 'v4' ? [...a.v4, ...b.v4] : [...a.v6, ...b.v6];
	return Array.from(new Set(list)).join(', ');
}

function normIfKey(ifname: string): string {
	return ifname.trim().replace(/\s+/g, '').toLowerCase();
}

export type InterfaceIpOverviewRow = {
	pci: string;
	ifname: string;
	mode: 'static' | 'dhcp';
	ipv4: string;
	ipv6: string;
	state: string;
	speed_grade: string;
	speed_mbps: number | null;
};

export type InterfacesIpOverview = {
	ok: true;
	nics_initialized: boolean;
	interfaces: InterfaceIpOverviewRow[];
	default_gateway: string;
	controller_managed_bak: boolean;
	controller_bak_files: string[];
};

export async function getInterfacesIpOverview(paths: Paths = getPaths()): Promise<InterfacesIpOverview> {
	const state = loadState(paths) as Record<string, unknown>;
	const rolesConf = readNicRolesConf(paths);
	const attachPci = resolveOsNicAttachPci(state as JsonObject, rolesConf);
	const bakFiles = detectControllerBakFiles(paths);

	let dhcpIfKeys = new Set<string>();
	let defaultGateway = '';
	try {
		const res = await runClishStdin('do show running-config', paths);
		if (res.ok) {
			const parsed = parseRunningInterfaceModesAndGateway(res.output);
			dhcpIfKeys = parsed.dhcpIfKeys;
			defaultGateway = parsed.defaultGateway;
		}
	} catch {
		/* ignore */
	}

	const roles = Array.isArray((rolesConf as { roles?: unknown } | null)?.roles)
		? ((rolesConf as { roles: Array<Record<string, unknown>> }).roles)
		: [];
	const byPci = new Map<string, Record<string, unknown>>();
	for (const row of roles) {
		if (!row || typeof row !== 'object') continue;
		const p = typeof row.pci === 'string' ? row.pci.trim() : '';
		if (p) byPci.set(p, row);
	}

	const interfaces: InterfaceIpOverviewRow[] = [];
	for (const pci of attachPci) {
		const row = byPci.get(pci);
		const vbras =
			row && typeof row.vbras === 'object' && row.vbras !== null ? (row.vbras as Record<string, unknown>) : null;
		let ifname = '';
		try {
			ifname = (typeof vbras?.name === 'string' ? vbras.name.trim() : '') || pciToVbrasIfname(pci);
		} catch {
			ifname = '';
		}
		if (!ifname) continue;
		const v4 = vbrasFamilyCidrs(vbras, 'v4').split(',')[0]?.trim() ?? '';
		const v6 = vbrasFamilyCidrs(vbras, 'v6').split(',')[0]?.trim() ?? '';
		const mode: 'static' | 'dhcp' = dhcpIfKeys.has(normIfKey(ifname)) ? 'dhcp' : 'static';
		interfaces.push({
			pci,
			ifname,
			mode,
			ipv4: mode === 'dhcp' ? '' : v4,
			ipv6: v6,
			state: typeof vbras?.state === 'string' && vbras.state.trim() ? vbras.state.trim() : '-',
			speed_grade: typeof vbras?.speed_grade === 'string' ? vbras.speed_grade : 'unknown',
			speed_mbps: typeof vbras?.speed_mbps === 'number' && Number.isFinite(vbras.speed_mbps) ? vbras.speed_mbps : null,
		});
	}

	return {
		ok: true,
		nics_initialized: computeNicsInitialized(state as JsonObject),
		interfaces,
		default_gateway: defaultGateway,
		controller_managed_bak: bakFiles.length > 0,
		controller_bak_files: bakFiles,
	};
}

export type InterfaceIpApplyItem = {
	pci: string;
	mode?: 'static' | 'dhcp';
	ipv4?: string;
	ipv6?: string;
};

/** 统一按已接管业务口列表批量下发 IPv4 / IPv6 / 静态-DHCP 与默认路由（无数量上限）。 */
export async function applyInterfacesIpConfig(params: {
	interfaces: unknown;
	default_gateway?: string | null;
	paths?: Paths;
}): Promise<{ ok: boolean; logs: string[] }> {
	const paths = params.paths ?? getPaths();
	const state = loadState(paths) as Record<string, unknown>;
	if (!computeNicsInitialized(state as JsonObject)) {
		throw new Error('请先在「业务网卡管理」中接管至少一块业务网卡');
	}

	const rolesConf = readNicRolesConf(paths);
	const attachPci = resolveOsNicAttachPci(state as JsonObject, rolesConf);
	const attachSet = new Set(attachPci);

	const rawItems = Array.isArray(params.interfaces) ? params.interfaces : [];
	const items: Array<{ pci: string; mode: 'static' | 'dhcp'; ipv4: string; ipv6: string }> = [];
	for (const raw of rawItems) {
		if (!raw || typeof raw !== 'object') continue;
		const o = raw as Record<string, unknown>;
		const pci = typeof o.pci === 'string' ? o.pci.trim() : '';
		if (!pci) continue;
		if (!attachSet.has(pci)) {
			throw new Error(`接口 ${pci} 不在已接管业务口池中`);
		}
		const mode: 'static' | 'dhcp' = o.mode === 'dhcp' ? 'dhcp' : 'static';
		const ipv4 = typeof o.ipv4 === 'string' ? o.ipv4.trim() : '';
		const ipv6 = typeof o.ipv6 === 'string' ? o.ipv6.trim() : '';
		if (mode === 'static' && ipv4 && !isCidr(ipv4)) {
			throw new Error(`接口 ${pci} IPv4 格式错误，请使用 CIDR（例如 10.0.0.2/24）`);
		}
		if (ipv6 && !isIpv6Cidr(ipv6)) {
			throw new Error(`接口 ${pci} IPv6 格式错误，请使用 CIDR（例如 2100::100/64）`);
		}
		items.push({ pci, mode, ipv4, ipv6 });
	}

	const gatewayProvided = Object.prototype.hasOwnProperty.call(params, 'default_gateway');
	const defaultGateway = gatewayProvided
		? typeof params.default_gateway === 'string'
			? params.default_gateway.trim()
			: ''
		: '';
	if (gatewayProvided && defaultGateway && !isIpv4(defaultGateway)) {
		throw new Error('默认路由网关格式错误（例如 10.0.0.1）');
	}
	if (items.length === 0 && !gatewayProvided) {
		throw new Error('请至少提交一条业务口配置或默认路由网关');
	}

	let dhcpIfKeys = new Set<string>();
	let oldGateway = '';
	try {
		const res = await runClishStdin('do show running-config', paths);
		if (res.ok) {
			const parsed = parseRunningInterfaceModesAndGateway(res.output);
			dhcpIfKeys = parsed.dhcpIfKeys;
			oldGateway = parsed.defaultGateway;
		}
	} catch {
		/* ignore */
	}

	const roles = Array.isArray((rolesConf as { roles?: unknown } | null)?.roles)
		? ((rolesConf as { roles: Array<Record<string, unknown>> }).roles)
		: [];
	const byPci = new Map<string, Record<string, unknown>>();
	for (const row of roles) {
		if (!row || typeof row !== 'object') continue;
		const p = typeof row.pci === 'string' ? row.pci.trim() : '';
		if (p) byPci.set(p, row);
	}

	const logs: string[] = [];
	const patchedVbras = new Map<string, { ifname: string; ip: string; ipv6: string }>();
	for (const item of items) {
		const row = byPci.get(item.pci);
		const vbras =
			row && typeof row.vbras === 'object' && row.vbras !== null ? (row.vbras as Record<string, unknown>) : null;
		const ifname = (typeof vbras?.name === 'string' ? vbras.name.trim() : '') || pciToVbrasIfname(item.pci);
		if (!ifname) throw new Error(`无法解析 ${item.pci} 的 VPP 接口名`);

		const oldV4 = vbrasFamilyCidrs(vbras, 'v4');
		const oldV6 = vbrasFamilyCidrs(vbras, 'v6');
		const wasDhcp = dhcpIfKeys.has(normIfKey(ifname));

		logs.push(`业务口 ${ifname}（${item.pci}，mode=${item.mode}）`);
		if (item.mode === 'dhcp') {
			const res = await applyPhysicalInterfaceDhcp(paths, {
				ifname,
				oldV4Cidr: oldV4 || undefined,
			});
			if (res.output?.trim()) logs.push(res.output.trim());
		} else {
			if (item.ipv4) {
				const res = await applyPhysicalInterfaceIpv4(paths, {
					ifname,
					cidr: item.ipv4,
					oldCidr: oldV4 || undefined,
					clearDhcp: wasDhcp,
				});
				if (res.output?.trim()) logs.push(res.output.trim());
			} else {
				if (wasDhcp) {
					await clearPhysicalInterfaceDhcp(paths, { ifname });
					logs.push(`已取消 DHCP：${ifname}`);
				}
				if (oldV4) {
					await clearPhysicalInterfaceAddresses(paths, { ifname, family: 'v4', oldCidr: oldV4 });
					logs.push(`已清除 IPv4：${oldV4}`);
				}
			}
		}

		if (item.ipv6) {
			const res6 = await applyPhysicalInterfaceIpv6(paths, {
				ifname,
				cidr: item.ipv6,
				oldCidr: oldV6 || undefined,
			});
			if (res6.output?.trim()) logs.push(res6.output.trim());
		} else if (oldV6) {
			await clearPhysicalInterfaceAddresses(paths, { ifname, family: 'v6', oldCidr: oldV6 });
			logs.push(`已清除 IPv6：${oldV6}`);
		}

		patchedVbras.set(item.pci, {
			ifname,
			ip: item.mode === 'dhcp' ? '' : item.ipv4,
			ipv6: item.ipv6,
		});
	}

	if (gatewayProvided && (defaultGateway || oldGateway)) {
		const routeRes = await applyDefaultRouteVia(paths, {
			gw: defaultGateway,
			oldGw: oldGateway || undefined,
		});
		if (routeRes.output?.trim()) logs.push(routeRes.output.trim());
		logs.push(defaultGateway ? `已更新默认路由网关：${defaultGateway}` : `已清除默认路由网关：${oldGateway}`);
	}

	let nicRolesAfter: Record<string, unknown> | null = null;
	if (rolesConf && typeof rolesConf === 'object') {
		const arr = Array.isArray((rolesConf as { roles?: unknown }).roles)
			? ((rolesConf as { roles: Array<Record<string, unknown>> }).roles)
			: [];
		for (const [pci, patch] of patchedVbras.entries()) {
			const row = arr.find((x) => x && typeof x === 'object' && String(x.pci ?? '').trim() === pci);
			if (!row) continue;
			if (!row.vbras || typeof row.vbras !== 'object') row.vbras = {};
			const vb = row.vbras as Record<string, unknown>;
			vb.name = patch.ifname;
			vb.ip = patch.ip;
			vb.ipv6 = patch.ipv6;
		}
		nicRolesAfter = rolesConf as Record<string, unknown>;
	}

	await syncNicRolesSnapshot(paths, logs, nicRolesAfter);
	pokeMonitoringAgent(paths);

	return { ok: true, logs };
}
