import type { Router } from 'express';
import os from 'node:os';
import { fetchVbrasInterfaceTelemetry, lookupVbrasTeleIp } from '../../nicRolesSnapshot.js';
import { resolveMgmtIpv4Detailed } from '../../lib/managementIpReporter.js';
import { serviceReachabilityForStatus } from '../../lib/serviceReachability.js';
import { readSdncConsoleBase, readSdncCsmctlAddress } from '../../lib/sdncServiceConfig.js';
import { ensureNicRolesSnapshotFresh, resolveOsNicAttachPci } from '../../services/network/netApply.js';
import {
	findOsIpv4ForPci,
	isValidIpv4,
	persistMgmtContextChanges,
	resolveMgmtProtectionContext,
	type MgmtProtectionContext,
} from '../../services/network/mgmtNicResolver.js';
import { readNicIdentity } from '../../services/network/nicIdentity.js';
import { detectControllerBakFiles } from '../../services/network/nicPoolOccupation.js';
import {
	EMPTY_SYSTEM_STATS,
	readOsPrettyName,
	tracePayload,
	vbrasRunningFromDetails,
} from './helpers.js';
import {
	computeNicsInitialized,
	getOsNicStateMap,
	getPaths,
	getSystemStats,
	getVbrasProcessDetailsAsync,
	listAvailablePciNics,
	listOsNics,
	listPciNicsDetailed,
	describePciNicForStatus,
	loadState,
	normalizeVppCliIfname,
	nicRolesSnapshotCriticallyStale,
	nicRolesSnapshotNeedsRefresh,
	parseLinkSpeedToMbps,
	readNicRolesConf,
	readRegisterVrName,
	readVrcontrolString,
	runVbrasCli,
	speedMbpsToGrade,
	type SystemStats,
} from '../../vrwizard.js';

let lastAutoNicRolesSyncMs = 0;
/** 常规 IP/速率漂移：最短同步间隔，避免每 5s 轮询都打满 vbras CLI */
const AUTO_NIC_ROLES_SYNC_MS = 15_000;

export function registerStatusRoute(r: Router): void {
	r.get('/status', async (req, res) => {
		const degraded: string[] = [];
		const paths = getPaths();
		const state = loadState(paths);
		const sdnc_csmctl_address = readSdncCsmctlAddress(paths);
		const sdwan_manageip = sdnc_csmctl_address;
		const sdnc_console_base = readSdncConsoleBase(paths);
		const ai_soc_base = readVrcontrolString(paths, 'ai_soc_base') || null;
		let rolesConf = readNicRolesConf(paths);
		const pciNicsDetailed = listPciNicsDetailed({ rolesConf });
		const pcis = pciNicsDetailed.length > 0 ? pciNicsDetailed.map((x) => x.pci) : listAvailablePciNics({ rolesConf });
		const attachPci = resolveOsNicAttachPci(state, rolesConf);
		const stateRec = state as Record<string, unknown>;
		const requestLocalAddress = req.socket?.localAddress ?? null;
		const nicsInitialized = computeNicsInitialized(state);
		const vrName = readRegisterVrName(paths);

		const osNics = listOsNics();
		const osNicState = getOsNicStateMap(osNics);
		const system_info = {
			hostname: os.hostname(),
			platform: os.platform(),
			arch: os.arch(),
			kernel: os.release(),
			node: process.version,
		};
		const os_name = readOsPrettyName();

		let cli_ok = false;
		let version = '';
		let cli_error: string | null = null;
		const settled = await Promise.allSettled([
			getSystemStats(),
			getVbrasProcessDetailsAsync(),
			runVbrasCli(paths, 'show version\n', 2000).then(
				(v) => ({ ok: true as const, v: v.trim(), err: null as string | null }),
				(e) => ({ ok: false as const, v: '', err: e instanceof Error ? e.message : String(e) }),
			),
			fetchVbrasInterfaceTelemetry(paths),
			resolveMgmtProtectionContext({
				paths,
				state: stateRec,
				pciNics: pciNicsDetailed,
				requestLocalAddress,
				// 未完成网卡初始化前仅实时预览，不在只读 /status 抢先写死 mgmt_pci（避免出厂重标时被旧页跳回或轮询回锁）；
				// 已初始化老机若历史上缺 mgmt_pci 仍允许补齐写盘。
				persistFromSession: nicsInitialized,
			}),
		]);

		let mgmtCtx: MgmtProtectionContext;
		if (settled[4]?.status === 'fulfilled') {
			mgmtCtx = settled[4].value;
			if (mgmtCtx.stateChanged) persistMgmtContextChanges(paths, mgmtCtx);
		} else {
			degraded.push('mgmt_nic_probe');
			const fallbackId = readNicIdentity(stateRec);
			mgmtCtx = {
				mgmtPci: fallbackId.mgmtPci,
				mgmtPciLocked: Boolean(fallbackId.mgmtPci),
				sessionMgmtPci: fallbackId.mgmtPci,
				effectiveAccessPcis: fallbackId.mgmtPci ? [fallbackId.mgmtPci] : [],
				mgmtPcis: fallbackId.mgmtPci ? [fallbackId.mgmtPci] : [],
				mgmtPciFilled: false,
				effectiveMgmtPci: fallbackId.mgmtPci,
				controlPlanePci: fallbackId.controlPlanePci ?? null,
				controlPlanePciChanged: false,
				controlPlanePcis: fallbackId.controlPlanePci ? [fallbackId.controlPlanePci] : [],
				mgmtRoutePcis: [],
				requestLocalOsPcis: [],
				protectedMgmtPcis: [fallbackId.mgmtPci, fallbackId.controlPlanePci].filter((x): x is string => Boolean(x)),
				isSeparated: Boolean(fallbackId.mgmtPci && fallbackId.controlPlanePci && fallbackId.controlPlanePci !== fallbackId.mgmtPci),
				usedRuntimeFallback: false,
				stateChanged: false,
				controlPlaneRoutes: {
					hasConfiguredTarget: false,
					sdnc: null,
					csmctl: null,
					primaryPci: null,
					controlPlanePcis: [],
					primarySrcIpv4: '',
				},
				requestLocal: { ip: '', isLoopback: false, ifnames: [], pcis: [] },
			};
		}

		const displayMgmtPci = mgmtCtx.sessionMgmtPci;
		const reportedMgmt = await resolveMgmtIpv4Detailed(paths, {
			state: stateRec,
			rolesConf,
			pciNicsDetailed,
			osNicState,
			controlPlaneRoutes: mgmtCtx.controlPlaneRoutes,
		});

		let stats: SystemStats = { ...EMPTY_SYSTEM_STATS };
		if (settled[0]?.status === 'fulfilled') stats = settled[0].value;
		else degraded.push('system_stats');

		let vbrasProc: Record<string, unknown> | null = null;
		if (settled[1]?.status === 'fulfilled') vbrasProc = settled[1].value;
		else degraded.push('vbras_process');

		if (settled[2]?.status === 'fulfilled') {
			const cliOut = settled[2].value;
			if (cliOut.ok) {
				version = cliOut.v;
				cli_ok = true;
			} else {
				cli_ok = false;
				cli_error = cliOut.err;
				degraded.push('vbras_cli');
			}
		} else {
			degraded.push('vbras_cli');
			const reason = settled[2]?.status === 'rejected' ? settled[2].reason : undefined;
			cli_error = reason instanceof Error ? reason.message : String(reason ?? 'vbras_cli_failed');
		}

		let vbrasIfTele: Map<string, { state: string; ip: string }> | null = null;
		if (settled[3]?.status === 'fulfilled') vbrasIfTele = settled[3].value;
		else degraded.push('vbras_if_tele');

		const vbrasIsRunning = vbrasRunningFromDetails(vbrasProc);

		const criticalNicStale = nicRolesSnapshotCriticallyStale(rolesConf, pcis);
		const nicStale = nicRolesSnapshotNeedsRefresh(rolesConf, { vbrasIfTele, pcis, attachPci });
		if (nicStale || mgmtCtx.stateChanged) {
			const now = Date.now();
			if (criticalNicStale || mgmtCtx.stateChanged || now - lastAutoNicRolesSyncMs >= AUTO_NIC_ROLES_SYNC_MS) {
				lastAutoNicRolesSyncMs = now;
				const fresh = await ensureNicRolesSnapshotFresh(paths, {
					pcis,
					attachPci,
					vbrasIfTele,
					force: true,
				});
				if (fresh.rolesConf) rolesConf = fresh.rolesConf;
			}
		}

		const roles = Array.isArray((rolesConf as any)?.roles) ? ((rolesConf as any).roles as any[]) : [];
		const findByPci = (pci: string) => roles.find((row) => row && typeof row === 'object' && (row as any).pci === pci);
		const buildNetEntry = (
			pci: string,
			role: 'mgmt' | 'control_plane' | 'dataplane',
			tele: Map<string, { state: string; ip: string }> | null,
		) => {
			const row = findByPci(pci);
			const attached = !!(row && (row as any).attached);
			const osInfo = (row && typeof (row as any).os === 'object' ? (row as any).os : null) as any;
			const vInfo = (row && typeof (row as any).vbras === 'object' ? (row as any).vbras : null) as any;
			const vppOk = attached && !!(vInfo && vInfo.name);

			const osIfName =
				String(osInfo?.name ?? '').trim() ||
				(pciNicsDetailed.find((x) => x.pci === pci)?.ifnames?.[0] ?? '');
			const stOs = osIfName ? osNicState[osIfName] : undefined;

			let displayName = '';
			let ip = '-';
			let gateway: string | null = null;
			let source: 'os' | 'vpp' = 'os';
			if (vppOk) {
				source = 'vpp';
				displayName = normalizeVppCliIfname(String(vInfo.name ?? ''));
				ip = String(vInfo.ip ?? '-') || '-';
				const liveIp = lookupVbrasTeleIp(tele, displayName);
				if (liveIp != null) ip = liveIp;
				gateway = typeof vInfo.gateway === 'string' ? vInfo.gateway : null;
			} else {
				source = 'os';
				displayName = osIfName;
				ip = String(osInfo?.ip ?? '-') || '-';
			}

			if (!displayName) {
				displayName = pciNicsDetailed.find((x) => x.pci === pci)?.ifnames?.[0] ?? '';
			}
			if (!displayName && vppOk) displayName = normalizeVppCliIfname(String(vInfo.name ?? ''));

			// 已接 vbras 的口只用 VPP 地址；OS 兜底仅用于未接管的 OS 网口（含 bridge/bond/VLAN 下追）
			if (!vppOk && ip === '-') {
				if (stOs?.ipv4) {
					ip = stOs.ipv4;
				} else if (role === 'mgmt' || role === 'control_plane') {
					const bridgedIp = findOsIpv4ForPci(pci, pciNicsDetailed, osNicState);
					if (bridgedIp) ip = bridgedIp;
				}
			}

			const hw =
				vInfo && vInfo.vpp_hw && typeof vInfo.vpp_hw === 'object' ? (vInfo.vpp_hw as Record<string, unknown>) : null;

			let rate = '-';
			if (vppOk && vInfo) {
				const vg = typeof vInfo.speed_grade === 'string' ? vInfo.speed_grade.trim() : '';
				if (vg && vg !== 'unknown') rate = vg;
				else if (typeof vInfo.speed_mbps === 'number' && Number.isFinite(vInfo.speed_mbps) && vInfo.speed_mbps > 0) {
					rate = speedMbpsToGrade(vInfo.speed_mbps);
				} else if (hw?.link_speed != null) {
					const pm = parseLinkSpeedToMbps(hw.link_speed);
					if (pm != null && pm > 0) rate = speedMbpsToGrade(pm);
				}
			} else {
				const og = typeof osInfo?.speed_grade === 'string' ? osInfo.speed_grade.trim() : '';
				if (og && og !== 'unknown') rate = og;
				else {
					const om = osInfo?.speed_mbps;
					if (typeof om === 'number' && Number.isFinite(om) && om > 0) rate = speedMbpsToGrade(om);
					else {
						const sp = stOs?.speed_mbps ?? stOs?.speed;
						if (typeof sp === 'number' && Number.isFinite(sp) && sp > 0) rate = speedMbpsToGrade(sp);
					}
				}
			}

			let display = ip;
			if (ip !== '-' && rate !== '-') display = `${ip} / ${rate}`;

			let link: {
				speed_mbps: number | null;
				speed_grade: string;
				duplex: string;
				mtu: number | null;
				carrier: boolean | null;
				driver: string;
			};

			if (vppOk && vInfo) {
				let speed_mbps = typeof vInfo.speed_mbps === 'number' && Number.isFinite(vInfo.speed_mbps) ? vInfo.speed_mbps : null;
				let speed_grade =
					typeof vInfo.speed_grade === 'string' && vInfo.speed_grade.trim() ? String(vInfo.speed_grade).trim() : 'unknown';
				let duplex =
					typeof vInfo.duplex === 'string' && vInfo.duplex.trim() ? String(vInfo.duplex).trim().toLowerCase() : 'unknown';
				let mtu = typeof vInfo.mtu === 'number' && Number.isFinite(vInfo.mtu) ? vInfo.mtu : null;
				let carrier = typeof vInfo.carrier === 'boolean' ? vInfo.carrier : null;
				let driver = typeof vInfo.driver === 'string' ? vInfo.driver : '';
				if (hw) {
					if (!duplex || duplex === 'unknown') {
						if (typeof hw.negotiated_duplex === 'string') duplex = String(hw.negotiated_duplex).toLowerCase();
					}
					if (mtu == null && typeof hw.mtu === 'number') mtu = hw.mtu;
					if (carrier == null && typeof hw.carrier === 'string') {
						const c = String(hw.carrier).toLowerCase();
						carrier = c === 'up' ? true : c === 'down' ? false : null;
					}
					if (!driver && typeof hw.nic_model === 'string') driver = String(hw.nic_model);
					if ((speed_mbps == null || speed_mbps <= 0) && hw.link_speed != null) {
						const pm = parseLinkSpeedToMbps(hw.link_speed);
						if (pm != null && pm > 0) speed_mbps = pm;
					}
				}
				if (speed_grade === 'unknown' && speed_mbps != null && speed_mbps > 0) speed_grade = speedMbpsToGrade(speed_mbps);
				link = { speed_mbps, speed_grade, duplex, mtu, carrier, driver };
			} else {
				link = {
					speed_mbps: (typeof osInfo?.speed_mbps === 'number' ? osInfo.speed_mbps : stOs?.speed_mbps ?? stOs?.speed) ?? null,
					speed_grade: (typeof osInfo?.speed_grade === 'string' && osInfo.speed_grade
						? osInfo.speed_grade
						: rate !== '-'
							? rate
							: 'unknown') as string,
					duplex: (typeof osInfo?.duplex === 'string' ? osInfo.duplex : stOs?.duplex) ?? 'unknown',
					mtu: (typeof osInfo?.mtu === 'number' ? osInfo.mtu : stOs?.mtu) ?? null,
					carrier: typeof osInfo?.carrier === 'boolean' ? osInfo.carrier : (stOs?.carrier ?? null),
					driver: (typeof osInfo?.driver === 'string' ? osInfo.driver : stOs?.driver) || '',
				};
				if (link.speed_grade === 'unknown' && rate !== '-') link.speed_grade = rate;
				if (link.speed_mbps == null && typeof stOs?.speed_mbps === 'number') link.speed_mbps = stOs.speed_mbps;
				else if (link.speed_mbps == null && typeof stOs?.speed === 'number') link.speed_mbps = stOs.speed;
			}

			const nic_os = osInfo
				? {
						name: String(osInfo.name ?? ''),
						state: String(osInfo.state ?? '-'),
						ip: String(osInfo.ip ?? '-'),
						speed_grade: typeof osInfo.speed_grade === 'string' ? osInfo.speed_grade : 'unknown',
					}
				: null;
			const nic_vbras = vInfo
				? {
						name: String(vInfo.name ?? ''),
						state: String(vInfo.state ?? '-'),
						ip: String(vInfo.ip ?? '-'),
						speed_grade: typeof vInfo.speed_grade === 'string' ? vInfo.speed_grade : 'unknown',
					}
				: null;

			return {
				role,
				attached,
				source,
				pci,
				name: displayName || '-',
				ip,
				gateway,
				rate,
				display,
				link,
				os_ifname: osIfName || null,
				nic_os,
				nic_vbras,
			};
		};

		const dataplane = attachPci.map((pci) => buildNetEntry(pci, 'dataplane', vbrasIfTele));
		const net_overview: Record<string, unknown> = {
			mgmt: displayMgmtPci
				? buildNetEntry(displayMgmtPci, 'mgmt', vbrasIfTele)
				: {
						role: 'mgmt',
						attached: false,
						source: 'os',
						pci: null,
						name: '-',
						ip: '-',
						gateway: null,
						rate: '-',
						display: '请使用管理地址打开本页',
						link: null,
						os_ifname: null,
						nic_os: null,
						nic_vbras: null,
						identity_missing: true,
					},
			control_plane: null,
			session_access: [] as ReturnType<typeof buildNetEntry>[],
			dataplane,
		};
		const accessSet = new Set([displayMgmtPci, ...mgmtCtx.effectiveAccessPcis].filter((x): x is string => Boolean(x)));
		if (mgmtCtx.controlPlanePci && !accessSet.has(mgmtCtx.controlPlanePci)) {
			const cpEntry = buildNetEntry(mgmtCtx.controlPlanePci, 'control_plane', vbrasIfTele);
			if (cpEntry.ip === '-') {
				const matchedHit = [mgmtCtx.controlPlaneRoutes.sdnc, mgmtCtx.controlPlaneRoutes.csmctl].find(
					(h) => h?.ok && h.pcis.includes(mgmtCtx.controlPlanePci!) && isValidIpv4(h.src),
				);
				if (matchedHit?.src) {
					cpEntry.ip = matchedHit.src;
					cpEntry.display = cpEntry.rate !== '-' ? `${cpEntry.ip} / ${cpEntry.rate}` : cpEntry.ip;
				}
			}
			net_overview.control_plane = cpEntry;
		}
		const sessionAccessEntries: ReturnType<typeof buildNetEntry>[] = [];
		for (const spci of mgmtCtx.requestLocalOsPcis) {
			if (!spci || spci === displayMgmtPci || spci === mgmtCtx.controlPlanePci) continue;
			sessionAccessEntries.push(buildNetEntry(spci, 'mgmt', vbrasIfTele));
		}
		net_overview.session_access = sessionAccessEntries;
		const net_init_ok = dataplane.length > 0 && dataplane.every((e) => e.source === 'vpp');
		const controller_bak_files = detectControllerBakFiles(paths);
		const controller_managed_bak = controller_bak_files.length > 0;

		const last_apply = state.last_apply && typeof state.last_apply === 'object' ? state.last_apply : null;

		const service_reachability = serviceReachabilityForStatus(paths);

		res.json({
			...tracePayload(res),
			vbras_running: vbrasIsRunning,
			vr_name: vrName,
			vbras_process: vbrasProc,
			cli_sock: paths.vbrasCliSock,
			startup_conf: paths.vbrasCliStartupConf,
			system_info,
			os_name,
			stats,
			os_nics: osNics,
			os_nic_state: osNicState,
			pci_nics: (pciNicsDetailed.length > 0 ? pciNicsDetailed : pcis.map((pci) => ({ pci, ifnames: [], macs: [] }))).map(
				describePciNicForStatus,
			),
			mgmt_pci: displayMgmtPci,
			mgmt_pci_locked: mgmtCtx.mgmtPciLocked,
			control_plane_pci: mgmtCtx.controlPlanePci,
			mgmt_route_pcis: mgmtCtx.mgmtRoutePcis,
			session_mgmt_pcis: mgmtCtx.requestLocalOsPcis,
			session_local_ip: mgmtCtx.requestLocal.ip || null,
			protected_mgmt_pcis: mgmtCtx.protectedMgmtPcis,
			mgmt_separated: mgmtCtx.isSeparated,
			reported_management_ip: reportedMgmt.ip || null,
			reported_management_ip_source: reportedMgmt.source,
			os_nic_attach_pci: Array.isArray(state.os_nic_attach_pci) ? state.os_nic_attach_pci : [],
			nics_initialized: nicsInitialized,
			nic_roles: rolesConf,
			net_overview,
			net_init_ok,
			controller_managed_bak,
			controller_bak_files,
			last_apply,
			sdnc_console_base,
			sdnc_csmctl_address,
			sdwan_manageip,
			tower_base: null,
			compute_tower_base: null,
			ai_soc_base,
			service_reachability,
			version,
			cli_ok,
			cli_error,
			...(degraded.length > 0 ? { degraded } : {}),
		});
	});
}
