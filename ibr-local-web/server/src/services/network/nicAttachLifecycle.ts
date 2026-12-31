/**
 * 业务网卡接管池生命周期管理（Clean-Slate 目标态）：
 * - 整机物理 PCI 网卡严格分为「受保护管理面网卡」与「VPP 业务网卡池（os_nic_attach_pci）」。
 * - os_nic_attach_pci 与实际绑定 vfio-pci/VPP 的非管理口保持 1:1 强一致：未入池/移出池的非管理口若处于 vfio-pci 则退回 OS。
 * - 不设 6 块硬上限（>= 8 块仅在预览给出大页/核数提醒）。
 * - 动态增/删口重启 VBRAS 绝不按 last_apply 清扫已有在池业务口 IP。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import {
	buildNicRolesSnapshot,
	computeNicsInitialized,
	ipLinkSet,
	listPciNicsDetailed,
	loadState,
	pciToVppCliIfname,
	readNicRolesConf,
	runVbrasCli,
	saveState,
	startVbras,
	stopVbras,
	waitForVbrasCliSock,
	writeNicRolesConf,
	type Paths,
	type PciNic,
} from '../../vrwizard.js';
import {
	clearClishInterfacesForPcis,
	clearLastApplyInterfaceIps,
	ensureFrrActive,
	flushOsInterfaceAddresses,
	resetFrrFactoryBaseline,
	suppressUnappliedInterfaceIps,
} from './nicInitClean.js';
import {
	listVfioBoundPcis,
	normalizePciId,
	readNicIdentity,
	resolvePoolReleasePcis,
} from './nicIdentity.js';
import { resolveMgmtProtectionContext, type MgmtNicProbeDeps } from './mgmtNicResolver.js';
import {
	buildCleanInterfaceStanza,
	mergeStartupInterfaceStanzas,
	pciToClishIfaceName,
	readStartupConfigFile,
	removeStartupInterfaceStanzas,
	writeStartupConfigFile,
} from './startupConfigMerge.js';
import { rebindPcisToOs } from './pciDriverRebind.js';
import { writeFactoryRegisterVrTemplate } from '../../lib/registerVrIdentity.js';
import { invalidateManagementIpReportCache } from '../../lib/managementIpReporter.js';
import {
	clearAgentChecksum,
	clearAgentDownloadCache,
	clearAgentRegistrationFinish,
	pokeMonitoringAgent,
	pokeVrctlAgent,
} from '../forwarding/forwardingExtended.js';
import {
	mgmtVppBoundWarning,
	probeVppBound,
	requiresRestartToEnterVpp,
	type VppBoundProbe,
} from './vppBound.js';
import { applyCleanPhysicalInterfaceViaClish } from './interfaceClishApply.js';
import { probeRemovePcisOccupation, type RemoveNicOccupation } from './nicPoolOccupation.js';
import { syncVbrasStartupDpdkWhitelist } from './vbrasStartupConf.js';

export const VPP_HOT_ATTACH_SUPPORTED = false;
export const FACTORY_RESET_CONFIRM = 'FACTORY_RESET';
export const POOL_SOFT_WARN_THRESHOLD = 8;

function deleteLegacyStateFields(state: Record<string, unknown>): void {
	delete state.wan_pci;
	delete state.lan_pci;
	delete state.extra_lans;
	delete state.init_mode;
	delete state.attach_nic_modes;
}

function readCurrentAttachPcis(state: Record<string, unknown>): string[] {
	if (!Array.isArray(state.os_nic_attach_pci)) return [];
	const out: string[] = [];
	for (const raw of state.os_nic_attach_pci as unknown[]) {
		const p = normalizePciId(raw);
		if (p && !out.includes(p)) out.push(p);
	}
	return out;
}

function normalizeTargetPcis(rawList: unknown): string[] {
	if (!Array.isArray(rawList)) return [];
	const out: string[] = [];
	for (const raw of rawList) {
		const p = normalizePciId(raw);
		if (p && !out.includes(p)) out.push(p);
	}
	return out;
}

function ifnamesMatchLoose(a: string, b: string): boolean {
	const na = a.trim().replace(/\s+/g, '').toLowerCase();
	const nb = b.trim().replace(/\s+/g, '').toLowerCase();
	return Boolean(na && nb && na === nb);
}

function shouldClearNatOutIfname(natOut: unknown, removedPcis: string[], pciNics: PciNic[]): boolean {
	const cur = typeof natOut === 'string' ? natOut.trim() : '';
	if (!cur || removedPcis.length === 0) return false;
	for (const pci of removedPcis) {
		try {
			if (ifnamesMatchLoose(cur, pciToVppCliIfname(pci))) return true;
			if (ifnamesMatchLoose(cur, pciToClishIfaceName(pci))) return true;
		} catch {
			/* ignore */
		}
		const dev = pciNics.find((d) => d.pci === pci);
		if (dev?.ifnames?.some((n) => ifnamesMatchLoose(cur, n))) return true;
	}
	return false;
}

export function prepareOsLinkStates(params: {
	pciNics: PciNic[];
	addPcis: string[];
	logs: string[];
}): void {
	const addSet = new Set(params.addPcis.map(normalizePciId).filter(Boolean));
	if (addSet.size === 0) return;
	const toFlush: string[] = [];
	for (const dev of params.pciNics) {
		if (addSet.has(dev.pci)) toFlush.push(...dev.ifnames);
	}
	const unique = Array.from(new Set(toFlush));
	flushOsInterfaceAddresses(unique, params.logs);
	if (process.platform === 'win32') return;
	for (const ifn of unique) {
		try {
			ipLinkSet({ ifname: ifn, state: 'down' });
		} catch {
			/* ignore */
		}
	}
}

export function mergeCleanStartupForPcis(params: {
	paths: Paths;
	pcis: string[];
	removeSubinterfaces: boolean;
}): { content: string; preview: string; replacedNames: string[] } {
	const existing = readStartupConfigFile(params.paths.vbrasCliStartupConf);
	const stanzasByPci = params.pcis.map((pci) => ({
		pci,
		stanza: buildCleanInterfaceStanza(pci, 'static'),
	}));
	const merged = mergeStartupInterfaceStanzas({
		existingContent: existing,
		stanzasByPci,
		removeSubinterfaces: params.removeSubinterfaces,
	});
	writeStartupConfigFile(params.paths.vbrasCliStartupConf, merged.content);
	return merged;
}

export async function restartVbrasLogged(
	paths: Paths,
	logs: string[],
): Promise<{ ok: boolean; error?: string; frr_ok?: boolean }> {
	logs.push('正在停止 VBRAS 服务...');
	const stopRes = stopVbras();
	logs.push(stopRes.ok ? `VBRAS 服务已停止（${stopRes.message}）` : `停止服务失败: ${stopRes.message}`);
	if (!stopRes.ok) {
		console.warn(`[nicAttachLifecycle] restartVbrasLogged 停止 vbras 失败: ${stopRes.message}`);
	}

	logs.push('正在启动 VBRAS 服务...');
	const startRes = startVbras();
	logs.push('VBRAS 服务启动命令已发送');
	if (!startRes.ok) logs.push(`启动警告: ${startRes.message}`);

	logs.push('等待 VBRAS Socket 初始化 (超时 60s)...');
	const ready = await waitForVbrasCliSock(paths, 60_000);
	if (!ready) {
		logs.push('错误: Socket 文件未生成，启动可能失败');
		return { ok: false, error: 'VBRAS 启动失败 (Socket超时)' };
	}
	logs.push('Socket 已就绪，等待进程响应...');
	await new Promise((r) => setTimeout(r, 1000));
	try {
		const ver = await runVbrasCli(paths, 'show version\n', 5000);
		const s = ver.trim();
		logs.push(s ? `服务响应正常: ${s}` : '服务响应正常');
	} catch (e) {
		logs.push(`警告: 无法获取版本信息 (${e instanceof Error ? e.message : String(e)})`);
	}
	try {
		const ifOut = await runVbrasCli(paths, 'show interface address\n', 5000);
		const s = ifOut.trim();
		if (s) {
			logs.push('接口 IP 状态:');
			logs.push(s);
		}
	} catch {
		/* ignore */
	}
	const frrCheck = await ensureFrrActive(logs);
	if (!frrCheck.ok) {
		return {
			ok: false,
			frr_ok: false,
			error: frrCheck.error || 'VBRAS 已启动，但 FRR 服务未就绪（vtysh 不可用）',
		};
	}
	const konfdCheck = await waitForKonfdReady(logs);
	if (!konfdCheck.ok) {
		return {
			ok: false,
			frr_ok: true,
			error: konfdCheck.error || 'VBRAS 已启动，但 konfd 配置重放超时未就绪',
		};
	}
	return { ok: true, frr_ok: true };
}

function isKonfdLoaded(): boolean {
	try {
		const out = execFileSync('systemctl', ['show', '-p', 'LoadState', '--value', 'konfd.service'], {
			encoding: 'utf8',
			timeout: 3000,
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
		return out === 'loaded';
	} catch {
		return false;
	}
}

function isKonfdActive(): boolean {
	try {
		const out = execFileSync('systemctl', ['is-active', 'konfd.service'], {
			encoding: 'utf8',
			timeout: 3000,
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
		return out === 'active';
	} catch {
		return false;
	}
}

function isClishRestoreRunning(): boolean {
	try {
		execFileSync('pgrep', ['-f', 'clish_restore_cfg.bash'], {
			timeout: 3000,
			stdio: 'ignore',
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * 等待 konfd.service 完成 startup-config 异步重放并进入 active，
 * 避免紧接其后的 clish `do save` 撞上重放中段而截断 startup-config。
 */
export async function waitForKonfdReady(
	logs: string[],
	timeoutMs = 45_000,
): Promise<{ ok: boolean; error?: string }> {
	if (process.platform === 'win32') return { ok: true };
	if (!isKonfdLoaded()) {
		logs.push('未检测到已安装的 konfd.service，跳过配置重放等待');
		return { ok: true };
	}
	logs.push('等待 konfd 配置重放完成...');
	await new Promise((r) => setTimeout(r, 2000));
	const deadline = Date.now() + timeoutMs;
	let consecutiveOk = 0;
	while (Date.now() < deadline) {
		const ready =
			isKonfdActive() && !isClishRestoreRunning() && fs.existsSync('/tmp/konfd.socket');
		if (ready) {
			consecutiveOk += 1;
			if (consecutiveOk >= 2) {
				logs.push('konfd 配置重放已完成（active）');
				return { ok: true };
			}
		} else {
			consecutiveOk = 0;
		}
		await new Promise((r) => setTimeout(r, 500));
	}
	logs.push(`警告: konfd 配置重放等待超时（${Math.round(timeoutMs / 1000)}s）`);
	return { ok: false, error: 'VBRAS 已启动，但 konfd 配置重放超时未就绪' };
}

/** 供 API/测试：探测目标口是否需重启才能进 VPP。 */
export async function probeRequiresRestartForPcis(
	paths: Paths,
	pcis: string[],
	pciNics?: PciNic[] | null,
): Promise<{
	requires_vbras_restart: boolean;
	vpp_bound: VppBoundProbe[];
}> {
	const boundProbe = await probeVppBound(paths, pcis, pciNics);
	return {
		requires_vbras_restart: requiresRestartToEnterVpp(boundProbe.probes),
		vpp_bound: boundProbe.probes,
	};
}

export type PoolPreviewResult = {
	ok: boolean;
	error?: string;
	current_attach_pci: string[];
	target_attach_pci: string[];
	add_pcis: string[];
	keep_pcis: string[];
	remove_pcis: string[];
	protected_mgmt_pcis: string[];
	requires_vbras_restart: boolean;
	add_requires_restart: boolean;
	remove_requires_restart: boolean;
	vpp_bound: VppBoundProbe[];
	occupations: RemoveNicOccupation[];
	has_in_use_removals: boolean;
	config_content: string;
	preview_note: string;
	warnings: string[];
};

export type PoolDeps = {
	listPciNics?: (opts: { rolesConf: any }) => PciNic[];
	readPciDriver?: (pci: string) => string;
	probeVppBoundFn?: (paths: Paths, pcis: string[], pciNics: PciNic[]) => Promise<{ probes: VppBoundProbe[] }>;
	probeOccupationFn?: (paths: Paths, removePcis: string[]) => Promise<RemoveNicOccupation[]>;
	clearClishFn?: typeof clearClishInterfacesForPcis;
	prepareOsLinksFn?: typeof prepareOsLinkStates;
	stopVbrasFn?: typeof stopVbras;
	restartVbrasFn?: typeof restartVbrasLogged;
	rebindPcisFn?: typeof rebindPcisToOs;
	ipLinkSetFn?: typeof ipLinkSet;
	ensureFrrActiveFn?: typeof ensureFrrActive;
	applyCleanClishFn?: typeof applyCleanPhysicalInterfaceViaClish;
	suppressIpsFn?: typeof suppressUnappliedInterfaceIps;
	buildSnapshotFn?: typeof buildNicRolesSnapshot;
	pokeMonitoringFn?: (paths?: Paths) => boolean;
	syncDpdkWhitelistFn?: typeof syncVbrasStartupDpdkWhitelist;
};

function findUnmountedKeepPcis(keepPcis: string[], probes: VppBoundProbe[]): string[] {
	const out: string[] = [];
	for (const pci of keepPcis) {
		const pr = probes.find((p) => p.pci === pci);
		if (pr && !pr.in_dataplane && pr.driver.toLowerCase() !== 'vfio-pci') {
			out.push(pci);
		}
	}
	return out;
}

function computePoolDiff(params: {
	pciNics: PciNic[];
	protectedMgmtPcis: string[];
	currentAttach: string[];
	targetAttach: string[];
	readDriverFn?: (pci: string) => string;
}): {
	valid: boolean;
	error?: string;
	addPcis: string[];
	keepPcis: string[];
	removePcis: string[];
} {
	const protectedSet = new Set(params.protectedMgmtPcis.map(normalizePciId).filter(Boolean));
	const allPciSet = new Set(params.pciNics.map((d) => normalizePciId(d.pci)).filter(Boolean));

	const blocked = params.targetAttach.filter((p) => protectedSet.has(p));
	if (blocked.length > 0) {
		return {
			valid: false,
			error: `所选网卡包含系统保护的管理网卡（${Array.from(new Set(blocked)).join(', ')}），不可接管为业务网卡`,
			addPcis: [],
			keepPcis: [],
			removePcis: [],
		};
	}
	const unknown = params.targetAttach.filter((p) => !allPciSet.has(p));
	if (unknown.length > 0) {
		return {
			valid: false,
			error: `所选网卡不存在于本机 PCI 列表：${Array.from(new Set(unknown)).join(', ')}`,
			addPcis: [],
			keepPcis: [],
			removePcis: [],
		};
	}

	const currentSet = new Set(params.currentAttach);
	const targetSet = new Set(params.targetAttach);
	const addPcis = params.targetAttach.filter((p) => !currentSet.has(p));
	const keepPcis = params.targetAttach.filter((p) => currentSet.has(p));
	const vfioNonMgmt = listVfioBoundPcis(params.pciNics, params.readDriverFn).filter((p) => !protectedSet.has(p));
	const removePcis = resolvePoolReleasePcis({
		prevAttachPci: params.currentAttach,
		dataplaneCandidatePcis: vfioNonMgmt,
		protectedMgmtPcis: params.protectedMgmtPcis,
		targetAttachPci: Array.from(targetSet),
	});
	return { valid: true, addPcis, keepPcis, removePcis };
}

function buildPoolPreviewText(params: {
	paths: Paths;
	addPcis: string[];
	removePcis: string[];
	occupations: RemoveNicOccupation[];
}): string {
	const existing = readStartupConfigFile(params.paths.vbrasCliStartupConf);
	const parts: string[] = [];
	if (params.addPcis.length > 0) {
		const stanzas = params.addPcis.map((pci) => ({
			pci,
			stanza: buildCleanInterfaceStanza(pci, 'static'),
		}));
		const merged = mergeStartupInterfaceStanzas({
			existingContent: existing,
			stanzasByPci: stanzas,
			removeSubinterfaces: false,
		});
		parts.push(`# 新增接管接口配置（不写入 IP/DHCP）: ${params.addPcis.join(', ')}\n${merged.preview.trimEnd()}`);
	}
	if (params.removePcis.length > 0) {
		const stripped = removeStartupInterfaceStanzas({ existingContent: existing, pcis: params.removePcis });
		const occLines = params.occupations
			.filter((o) => o.in_use)
			.map((o) => `#   [占用] ${o.ifname} (${o.pci}): ${o.reasons.join('；')}`);
		parts.push(
			[
				`# 退回操作系统并清理以下接口配置（含子接口）: ${params.removePcis.join(', ')}`,
				...occLines,
				stripped.preview.trimEnd() || '# (无匹配接口配置)',
			].join('\n'),
		);
	}
	if (parts.length === 0) return '# 当前业务网卡无配置变更。\n';
	return parts.join('\n\n') + '\n';
}

function buildPoolWarnings(targetCount: number, hasInUseRemovals: boolean): string[] {
	const warnings: string[] = [];
	if (targetCount >= POOL_SOFT_WARN_THRESHOLD) {
		warnings.push(
			`当前接管业务网卡数量已达 ${targetCount} 块（≥ ${POOL_SOFT_WARN_THRESHOLD} 块），请确认宿主机内存与转发处理资源充足。`,
		);
	}
	if (targetCount === 0) {
		warnings.push(
			'当前未保留任何业务网卡：提交后将释放全部业务网卡并退回操作系统；不同于「恢复出厂设置」，设备注册身份与管理口配置将保留。',
		);
	}
	if (hasInUseRemovals) {
		warnings.push('待退回的业务网卡存在活跃业务配置或控制器引用，如需强制退回，请先勾选风险确认。');
	}
	return warnings;
}

function removeNeedsVbrasRestart(removePcis: string[], probes: VppBoundProbe[], readDriverFn?: (pci: string) => string): boolean {
	if (removePcis.length === 0) return false;
	for (const pci of removePcis) {
		const hit = probes.find((p) => p.pci === pci);
		if (hit && (hit.in_dataplane || hit.driver.toLowerCase() === 'vfio-pci')) return true;
		const drv = readDriverFn ? readDriverFn(pci).toLowerCase() : '';
		if (drv === 'vfio-pci') return true;
	}
	return false;
}

/** 预览业务网卡池对齐变更（不落盘、不重启）。 */
export async function previewNicPoolApply(params: {
	paths: Paths;
	targetPcis: unknown;
	requestLocalAddress?: string | null;
	mgmtProbeDeps?: MgmtNicProbeDeps;
	deps?: PoolDeps;
}): Promise<PoolPreviewResult> {
	const rolesConf = readNicRolesConf(params.paths);
	const listFn = params.deps?.listPciNics ?? listPciNicsDetailed;
	const pciNics = listFn({ rolesConf });
	const state = loadState(params.paths) as Record<string, unknown>;
	const targetPcis = normalizeTargetPcis(params.targetPcis);
	const currentAttach = readCurrentAttachPcis(state);

	const emptyFail = (error: string): PoolPreviewResult => ({
		ok: false,
		error,
		current_attach_pci: currentAttach,
		target_attach_pci: targetPcis,
		add_pcis: [],
		keep_pcis: [],
		remove_pcis: [],
		protected_mgmt_pcis: [],
		requires_vbras_restart: false,
		add_requires_restart: false,
		remove_requires_restart: false,
		vpp_bound: [],
		occupations: [],
		has_in_use_removals: false,
		config_content: '',
		preview_note: '',
		warnings: [],
	});

	if (pciNics.length === 0) return emptyFail('未发现网络控制器');

	const mgmtCtx = await resolveMgmtProtectionContext({
		paths: params.paths,
		state,
		pciNics,
		requestLocalAddress: params.requestLocalAddress,
		persistFromSession: computeNicsInitialized(state),
		deps: params.mgmtProbeDeps,
	});
	const diff = computePoolDiff({
		pciNics,
		protectedMgmtPcis: mgmtCtx.protectedMgmtPcis,
		currentAttach,
		targetAttach: targetPcis,
		readDriverFn: params.deps?.readPciDriver ?? params.mgmtProbeDeps?.readPciDriver,
	});
	if (!diff.valid) return emptyFail(diff.error || '目标业务口非法');

	const probePcis = Array.from(
		new Set([...diff.addPcis, ...diff.keepPcis, ...diff.removePcis, ...mgmtCtx.protectedMgmtPcis]),
	);
	const probeFn = params.deps?.probeVppBoundFn ?? probeVppBound;
	const boundProbe = probePcis.length > 0 ? await probeFn(params.paths, probePcis, pciNics) : { probes: [] };
	const unmountedKeepPcis = findUnmountedKeepPcis(diff.keepPcis, boundProbe.probes);
	const effectiveAddPcis = Array.from(new Set([...diff.addPcis, ...unmountedKeepPcis]));
	const addProbes = boundProbe.probes.filter((p) => effectiveAddPcis.includes(p.pci));
	const addNeedsRestart = effectiveAddPcis.length > 0 ? requiresRestartToEnterVpp(addProbes) : false;
	const removeNeedsRestart = removeNeedsVbrasRestart(
		diff.removePcis,
		boundProbe.probes,
		params.deps?.readPciDriver ?? params.mgmtProbeDeps?.readPciDriver,
	);
	const needsRestart = addNeedsRestart || removeNeedsRestart;

	const occFn = params.deps?.probeOccupationFn ?? probeRemovePcisOccupation;
	const occupations = diff.removePcis.length > 0 ? await occFn(params.paths, diff.removePcis) : [];
	const hasInUse = occupations.some((o) => o.in_use);
	const configContent = buildPoolPreviewText({
		paths: params.paths,
		addPcis: effectiveAddPcis,
		removePcis: diff.removePcis,
		occupations,
	});
	const warnings = buildPoolWarnings(targetPcis.length, hasInUse);
	const noteParts: string[] = [];
	if (effectiveAddPcis.length) noteParts.push(`新增接管 ${effectiveAddPcis.length} 块`);
	if (diff.removePcis.length) noteParts.push(`退回操作系统 ${diff.removePcis.length} 块`);
	if (effectiveAddPcis.length === 0 && diff.removePcis.length === 0) noteParts.push('无变更');
	noteParts.push(needsRestart ? '需短暂重启数据转发服务' : '无需重启服务');

	return {
		ok: true,
		current_attach_pci: currentAttach,
		target_attach_pci: targetPcis,
		add_pcis: diff.addPcis,
		keep_pcis: diff.keepPcis,
		remove_pcis: diff.removePcis,
		protected_mgmt_pcis: mgmtCtx.protectedMgmtPcis,
		requires_vbras_restart: needsRestart,
		add_requires_restart: addNeedsRestart,
		remove_requires_restart: removeNeedsRestart,
		vpp_bound: boundProbe.probes,
		occupations,
		has_in_use_removals: hasInUse,
		config_content: configContent,
		preview_note: noteParts.join(' · '),
		warnings,
	};
}

export type PoolApplyResult = {
	ok: boolean;
	logs: string[];
	attach_pci: string[];
	add_pcis: string[];
	remove_pcis: string[];
	error?: string;
	in_use_blocked?: boolean;
	occupations?: RemoveNicOccupation[];
	nic_roles?: unknown;
	requires_vbras_restart?: boolean;
	vbras_restarted?: boolean;
	rebind_failed?: string[];
	vpp_bound?: VppBoundProbe[];
	warnings?: string[];
};

/** 执行目标业务网卡池对齐（增量纳管 + 移出口强制退回 OS，1:1 强一致）。 */
export async function runNicPoolApply(params: {
	paths: Paths;
	targetPcis: unknown;
	forceCleanInUse?: boolean;
	requestLocalAddress?: string | null;
	mgmtProbeDeps?: MgmtNicProbeDeps;
	deps?: PoolDeps;
}): Promise<PoolApplyResult> {
	const logs: string[] = [];
	logs.push('【业务网卡池】执行 OS ↔ VPP 1:1 强一致对齐（零 WAN/LAN 身份，零 6 口限制）。');

	const rolesConf = readNicRolesConf(params.paths);
	const listFn = params.deps?.listPciNics ?? listPciNicsDetailed;
	const pciNics = listFn({ rolesConf });
	if (pciNics.length === 0) {
		return { ok: false, logs, attach_pci: [], add_pcis: [], remove_pcis: [], error: '未发现网络控制器' };
	}

	const state0 = loadState(params.paths) as Record<string, unknown>;
	const currentAttach = readCurrentAttachPcis(state0);
	const targetPcis = normalizeTargetPcis(params.targetPcis);
	const mgmtCtx = await resolveMgmtProtectionContext({
		paths: params.paths,
		state: state0,
		pciNics,
		requestLocalAddress: params.requestLocalAddress,
		persistFromSession: Boolean(params.requestLocalAddress),
		deps: params.mgmtProbeDeps,
	});
	const readDrv = params.deps?.readPciDriver ?? params.mgmtProbeDeps?.readPciDriver;
	const diff = computePoolDiff({
		pciNics,
		protectedMgmtPcis: mgmtCtx.protectedMgmtPcis,
		currentAttach,
		targetAttach: targetPcis,
		readDriverFn: readDrv,
	});
	if (!diff.valid) {
		return {
			ok: false,
			logs,
			attach_pci: currentAttach,
			add_pcis: [],
			remove_pcis: [],
			error: diff.error || '目标业务口非法',
		};
	}

	const { addPcis, keepPcis, removePcis } = diff;
	logs.push(
		`受保护管理口: ${mgmtCtx.protectedMgmtPcis.join(', ') || '-'}${
			mgmtCtx.controlPlanePci ? `（控制面出口: ${mgmtCtx.controlPlanePci}）` : ''
		}`,
	);
	logs.push(`目标池: [${targetPcis.join(', ') || '空池'}]；新增: [${addPcis.join(', ') || '-'}]；保留: [${keepPcis.join(', ') || '-'}]；移出/退回 OS: [${removePcis.join(', ') || '-'}]`);

	const occFn = params.deps?.probeOccupationFn ?? probeRemovePcisOccupation;
	const occupations = removePcis.length > 0 ? await occFn(params.paths, removePcis) : [];
	const hasInUse = occupations.some((o) => o.in_use);
	if (hasInUse && params.forceCleanInUse !== true) {
		const summary = occupations
			.filter((o) => o.in_use)
			.map((o) => `${o.ifname}(${o.reasons.join('、')})`)
			.join('；');
		logs.push(`已拦截删口：存在活跃业务占用且未勾选强制清理（${summary}）`);
		return {
			ok: false,
			logs,
			attach_pci: currentAttach,
			add_pcis: addPcis,
			remove_pcis: removePcis,
			in_use_blocked: true,
			occupations,
			error: `待退回的业务网卡存在活跃配置或控制器引用（${summary}），请勾选风险确认后再强制清理并退回`,
		};
	}
	if (hasInUse && params.forceCleanInUse === true) {
		logs.push('用户已确认风险：将强制清理待移除接口及其子接口的活跃配置并退回 OS。');
	}

	const probePcis = Array.from(new Set([...addPcis, ...keepPcis, ...removePcis, ...mgmtCtx.protectedMgmtPcis]));
	const probeFn = params.deps?.probeVppBoundFn ?? probeVppBound;
	const boundProbe = probePcis.length > 0 ? await probeFn(params.paths, probePcis, pciNics) : { probes: [] };
	for (const p of boundProbe.probes) {
		logs.push(
			`vpp_bound ${p.pci}: bound=${p.bound}(${p.reason}) in_dataplane=${p.in_dataplane} os_resident=${p.os_resident} driver=${p.driver || '-'}`,
		);
	}
	for (const mp of mgmtCtx.protectedMgmtPcis) {
		const mgmtWarn = mgmtVppBoundWarning(mp, boundProbe.probes);
		if (mgmtWarn) logs.push(mgmtWarn);
	}
	const unmountedKeepPcis = findUnmountedKeepPcis(keepPcis, boundProbe.probes);
	if (unmountedKeepPcis.length > 0) {
		logs.push(`检测到已登记但未进入数据转发面的网卡，将一并重新接管：${unmountedKeepPcis.join(', ')}`);
	}
	const effectiveAddPcis = Array.from(new Set([...addPcis, ...unmountedKeepPcis]));
	const addProbes = boundProbe.probes.filter((p) => effectiveAddPcis.includes(p.pci));
	let addNeedsRestart = effectiveAddPcis.length > 0 ? requiresRestartToEnterVpp(addProbes) : false;
	const removeNeedsRestart = removeNeedsVbrasRestart(removePcis, boundProbe.probes, readDrv);

	const clearClishFn = params.deps?.clearClishFn ?? clearClishInterfacesForPcis;
	const prepareLinksFn = params.deps?.prepareOsLinksFn ?? prepareOsLinkStates;
	const stopVbrasFn = params.deps?.stopVbrasFn ?? stopVbras;
	const restartVbrasFn = params.deps?.restartVbrasFn ?? restartVbrasLogged;
	const rebindPcisFn = params.deps?.rebindPcisFn ?? rebindPcisToOs;
	const ipLinkSetFn = params.deps?.ipLinkSetFn ?? ipLinkSet;
	const ensureFrrFn = params.deps?.ensureFrrActiveFn ?? ensureFrrActive;
	const applyCleanClishFn = params.deps?.applyCleanClishFn ?? applyCleanPhysicalInterfaceViaClish;
	const suppressIpsFn = params.deps?.suppressIpsFn ?? suppressUnappliedInterfaceIps;
	const buildSnapshotFn = params.deps?.buildSnapshotFn ?? buildNicRolesSnapshot;
	const pokeMonFn = params.deps?.pokeMonitoringFn ?? pokeMonitoringAgent;
	const syncDpdkFn = params.deps?.syncDpdkWhitelistFn ?? syncVbrasStartupDpdkWhitelist;

	// 1. 清理待移除口（含子接口），绝不触碰 keepPcis
	if (removePcis.length > 0) {
		await clearClishFn(params.paths, removePcis, logs, {
			removeSubinterfaces: true,
			clearAllFrrVsw: false,
		});
		const existingBeforeRm = readStartupConfigFile(params.paths.vbrasCliStartupConf);
		const stripped = removeStartupInterfaceStanzas({ existingContent: existingBeforeRm, pcis: removePcis });
		writeStartupConfigFile(params.paths.vbrasCliStartupConf, stripped.content);
		logs.push(`已从 startup-config 移除接口段（含子接口）: ${stripped.removedNames.join(', ') || '无匹配'}`);
	}

	// 2. 仅 flush/down 新增或待自愈的 OS 口，绝不触碰已正常在 VPP 的 keepPcis 或管理口
	if (effectiveAddPcis.length > 0) {
		prepareLinksFn({ pciNics, addPcis: effectiveAddPcis, logs });
	}

	// 3. 落盘精简 state.json 并删除废弃字段
	const nextState = loadState(params.paths) as Record<string, unknown>;
	deleteLegacyStateFields(nextState);
	if (mgmtCtx.mgmtPci) nextState.mgmt_pci = mgmtCtx.mgmtPci;
	if (mgmtCtx.mgmtPcis.length > 1) nextState.mgmt_pcis = mgmtCtx.mgmtPcis;
	else delete nextState.mgmt_pcis;
	nextState.control_plane_pci = mgmtCtx.controlPlanePci ?? null;
	nextState.os_nic_attach_pci = targetPcis;
	nextState.os_nic_attach = pciNics.filter((d) => targetPcis.includes(d.pci)).flatMap((d) => d.ifnames);
	if (shouldClearNatOutIfname(nextState.nat_out_ifname, removePcis, pciNics)) {
		logs.push(`已清空已移除接口对应的 nat_out_ifname: ${String(nextState.nat_out_ifname)}`);
		nextState.nat_out_ifname = null;
	}
	saveState(params.paths, nextState);

	// 4. 合并写入新增/自愈口的干净 startup-config 段（static: 仅 no shutdown）
	if (effectiveAddPcis.length > 0) {
		const merged = mergeCleanStartupForPcis({
			paths: params.paths,
			pcis: effectiveAddPcis,
			removeSubinterfaces: false,
		});
		logs.push(`已合并新增接口段到 startup-config（替换/新增: ${merged.replacedNames.join(', ') || '新增'}）`);
	}

	// 4b. 同步 /etc/vbras/startup.conf 的 dpdk 白名单（确保 VPP 重启时按 targetPcis 精确接管或写入 no-pci）
	const dpdkSync = syncDpdkFn(params.paths, targetPcis, logs);
	if (dpdkSync.changed && effectiveAddPcis.length > 0) {
		addNeedsRestart = true;
	}
	const needRestart = addNeedsRestart || removeNeedsRestart;

	const identityAfter = readNicIdentity(nextState);
	let snapshot = await buildSnapshotFn({
		pcis: pciNics.map((x) => x.pci),
		attachPci: targetPcis,
		identity: identityAfter,
		existing: rolesConf,
		pciDetails: pciNics,
		paths: params.paths,
	});
	writeNicRolesConf(params.paths, snapshot as any);

	// 5. 驱动切换与条件重启
	let vbrasRestarted = false;
	let rebindFailed: string[] = [];
	if (removeNeedsRestart) {
		logs.push('正在停止 VBRAS 以将移出/未入池的非管理口退回 OS...');
		const stopRes = stopVbrasFn();
		logs.push(stopRes.ok ? `VBRAS 服务已停止（${stopRes.message}）` : `停止服务失败: ${stopRes.message}`);
		if (!stopRes.ok) {
			console.warn(`[nicAttachLifecycle] runNicPoolApply 停止 vbras 失败，拒绝 vfio unbind: ${stopRes.message}`);
			logs.push('错误: VBRAS 仍在运行，拒绝 vfio unbind');
			rebindFailed = [...removePcis];
		} else {
			const rebound = await rebindPcisFn({
				pcis: removePcis,
				mgmtPci: mgmtCtx.effectiveMgmtPci,
				protectedMgmtPcis: mgmtCtx.protectedMgmtPcis,
				rolesConf,
				logs,
			});
			rebindFailed = rebound.failed;
			if (rebound.ok.length) logs.push(`已退回 OS: ${rebound.ok.join(', ')}`);
			if (rebindFailed.length) {
				console.warn(`[nicAttachLifecycle] runNicPoolApply 退回 OS 未完全成功: ${rebindFailed.join(', ')}`);
				logs.push(`退回 OS 未完全成功: ${rebindFailed.join(', ')}`);
			}
			const pciNicsAfter = listFn({ rolesConf: readNicRolesConf(params.paths) });
			const upNames = pciNicsAfter.filter((d) => removePcis.includes(d.pci)).flatMap((d) => d.ifnames);
			if (process.platform !== 'win32') {
				for (const ifn of Array.from(new Set(upNames))) {
					try {
						ipLinkSetFn({ ifname: ifn, state: 'up' });
						logs.push(`已 up OS 口: ${ifn}`);
					} catch (e) {
						logs.push(`up OS 口失败 ${ifn}: ${e instanceof Error ? e.message : String(e)}`);
					}
				}
			}
		}

		const restarted = await restartVbrasFn(params.paths, logs);
		vbrasRestarted = restarted.ok || restarted.frr_ok === false;
		if (!restarted.ok) {
			return {
				ok: false,
				logs,
				attach_pci: targetPcis,
				add_pcis: effectiveAddPcis,
				remove_pcis: removePcis,
				error: restarted.error || 'VBRAS 启动失败 (Socket超时)',
				requires_vbras_restart: true,
				vbras_restarted: vbrasRestarted,
				rebind_failed: rebindFailed,
				vpp_bound: boundProbe.probes,
			};
		}
		if (effectiveAddPcis.length > 0) {
			await suppressIpsFn({
				paths: params.paths,
				lastApply: nextState.last_apply,
				pcis: effectiveAddPcis,
				logs,
				phase: 'after-restart',
				allVsw: false,
			});
		}
	} else if (addNeedsRestart) {
		const restarted = await restartVbrasFn(params.paths, logs);
		vbrasRestarted = restarted.ok || restarted.frr_ok === false;
		if (!restarted.ok) {
			return {
				ok: false,
				logs,
				attach_pci: targetPcis,
				add_pcis: effectiveAddPcis,
				remove_pcis: removePcis,
				error: restarted.error || 'VBRAS 启动失败 (Socket超时)',
				requires_vbras_restart: true,
				vbras_restarted: vbrasRestarted,
				vpp_bound: boundProbe.probes,
			};
		}
		// 仅抑制新增/自愈口（effectiveAddPcis），严禁按 last_apply 清扫已正常在 VPP 的 keepPcis 上 SDNC 下发的地址
		await suppressIpsFn({
			paths: params.paths,
			lastApply: nextState.last_apply,
			pcis: effectiveAddPcis,
			logs,
			phase: 'after-restart',
			allVsw: false,
		});
	} else if (effectiveAddPcis.length > 0) {
		logs.push('已跳过 VBRAS 重启（P1：新增口已在 VPP 数据面且不在 OS）');
		const frrCheck = await ensureFrrFn(logs);
		if (!frrCheck.ok) {
			return {
				ok: false,
				logs,
				attach_pci: targetPcis,
				add_pcis: effectiveAddPcis,
				remove_pcis: removePcis,
				error: frrCheck.error || 'FRR 服务未就绪（vtysh 不可用）',
				requires_vbras_restart: false,
				vbras_restarted: false,
				vpp_bound: boundProbe.probes,
			};
		}
	}

	// 5b. 校验新增/自愈口是否真正进入了 VPP 数据面，未进入则自动回滚登记状态，杜绝假成功
	if (effectiveAddPcis.length > 0) {
		const pciNicsAfterStart = listFn({ rolesConf: readNicRolesConf(params.paths) });
		const postProbe = await probeFn(params.paths, effectiveAddPcis, pciNicsAfterStart);
		const failedAddPcis = effectiveAddPcis.filter((pci) => {
			const hit = postProbe.probes.find((p) => p.pci === pci);
			return !hit || (!hit.in_dataplane && hit.driver.toLowerCase() !== 'vfio-pci');
		});
		if (failedAddPcis.length > 0) {
			logs.push(`接管校验失败：以下网卡仍未进入数据转发面，开始自动回滚：${failedAddPcis.join(', ')}`);
			const failedSet = new Set(failedAddPcis);
			const rolledBackTargets = targetPcis.filter((p) => !failedSet.has(p));
			const rbState = loadState(params.paths) as Record<string, unknown>;
			rbState.os_nic_attach_pci = rolledBackTargets;
			rbState.os_nic_attach = pciNicsAfterStart
				.filter((d) => rolledBackTargets.includes(d.pci))
				.flatMap((d) => d.ifnames);
			saveState(params.paths, rbState);
			syncDpdkFn(params.paths, rolledBackTargets, logs);
			const existingStartup = readStartupConfigFile(params.paths.vbrasCliStartupConf);
			const strippedRb = removeStartupInterfaceStanzas({ existingContent: existingStartup, pcis: failedAddPcis });
			writeStartupConfigFile(params.paths.vbrasCliStartupConf, strippedRb.content);
			try {
				const rbSnapshot = await buildSnapshotFn({
					pcis: pciNicsAfterStart.map((x) => x.pci),
					attachPci: rolledBackTargets,
					identity: readNicIdentity(rbState),
					existing: readNicRolesConf(params.paths),
					pciDetails: pciNicsAfterStart,
					paths: params.paths,
				});
				writeNicRolesConf(params.paths, rbSnapshot as any);
			} catch {
				/* ignore */
			}
			return {
				ok: false,
				logs,
				attach_pci: rolledBackTargets,
				add_pcis: effectiveAddPcis.filter((p) => !failedSet.has(p)),
				remove_pcis: removePcis,
				error: `以下业务网卡未能成功接管到数据转发面（${failedAddPcis.join(', ')}），已自动回滚登记状态，请检查网卡驱动与转发服务日志`,
				requires_vbras_restart: needRestart,
				vbras_restarted: vbrasRestarted,
				rebind_failed: rebindFailed,
				vpp_bound: postProbe.probes,
			};
		}
	}

	// 6. 为新增/自愈口通过 clish 对齐干净 running-config（免重启场景必需；重启后对齐 admin up）
	for (const pci of effectiveAddPcis) {
		let ifname = '';
		try {
			ifname = pciToVppCliIfname(pci);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			if (!needRestart) {
				logs.push(`clish 热加失败 ${pci}: 无法解析 VPP 接口名：${msg}`);
				return {
					ok: false,
					logs,
					attach_pci: targetPcis,
					add_pcis: effectiveAddPcis,
					remove_pcis: removePcis,
					error: `startup 已更新，但无法解析 ${pci} 的 VPP 接口名，未能热加到 running：${msg}`,
					requires_vbras_restart: needRestart,
					vbras_restarted: vbrasRestarted,
					vpp_bound: boundProbe.probes,
				};
			}
			logs.push(`clish 热加跳过 ${pci}: ${msg}`);
			continue;
		}
		try {
			await applyCleanClishFn(params.paths, { ifname, mode: 'static' });
			logs.push(`已 clish 热加 running: ${ifname} + no shutdown`);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			logs.push(`clish 热加失败 ${ifname}: ${msg}`);
			return {
				ok: false,
				logs,
				attach_pci: targetPcis,
				add_pcis: effectiveAddPcis,
				remove_pcis: removePcis,
				error: `startup 已更新，但 clish 热加 running 失败（${ifname}）：${msg}`,
				requires_vbras_restart: needRestart,
				vbras_restarted: vbrasRestarted,
				vpp_bound: boundProbe.probes,
			};
		}
	}

	// 7. 刷新快照并主动通知 monitoring-agent 上报 VR3（缩短 SDNC 脏口缓存窗口）
	const pciDetailsFresh = listFn({ rolesConf: readNicRolesConf(params.paths) });
	try {
		snapshot = await buildSnapshotFn({
			pcis: pciDetailsFresh.map((x) => x.pci),
			attachPci: targetPcis,
			identity: identityAfter,
			existing: readNicRolesConf(params.paths),
			pciDetails: pciDetailsFresh,
			paths: params.paths,
		});
		writeNicRolesConf(params.paths, snapshot as any);
		logs.push('已刷新网卡快照');
	} catch (e) {
		logs.push(`快照刷新: ${e instanceof Error ? e.message : String(e)}`);
	}
	if (addPcis.length > 0 || removePcis.length > 0 || vbrasRestarted) {
		const poked = pokeMonFn(params.paths);
		logs.push(
			poked
				? '已触发 monitoring-agent 立即刷新 VR3 接口列表'
				: 'monitoring-agent 触发跳过（未注册、刚启动或未运行）',
		);
	}

	return {
		ok: true,
		logs,
		attach_pci: targetPcis,
		add_pcis: addPcis,
		remove_pcis: removePcis,
		nic_roles: readNicRolesConf(params.paths) ?? snapshot,
		requires_vbras_restart: needRestart,
		vbras_restarted: vbrasRestarted,
		rebind_failed: rebindFailed,
		vpp_bound: boundProbe.probes,
		warnings: buildPoolWarnings(targetPcis.length, false),
	};
}

export type FactoryIdentityResetResult = {
	identityWritten: boolean;
	finishCleared: boolean;
	cacheCleared: boolean;
	error?: string;
};

function applyAgentCacheClear(paths: Paths, logs: string[], phase: string): boolean {
	const prefix = phase ? `${phase}：` : '';
	const checksum = clearAgentChecksum(paths);
	if (checksum.ok) {
		logs.push(`${prefix}已清除 agent checksum（live 置空、persistent 删除）`);
	} else {
		logs.push(`${prefix}清除 agent checksum 失败: ${checksum.error}`);
	}
	const download = clearAgentDownloadCache(paths);
	if (download.ok) {
		logs.push(
			download.removed.length > 0
				? `${prefix}已清除 agent download 缓存（${download.removed.length} 个文件）`
				: `${prefix}agent download 目录已空或已就绪（无 bak 可清）`,
		);
	} else {
		logs.push(`${prefix}清除 agent download 缓存失败: ${download.error}`);
	}
	return checksum.ok && download.ok;
}

export function resetFactoryDeviceIdentity(paths: Paths, logs: string[]): FactoryIdentityResetResult {
	try {
		writeFactoryRegisterVrTemplate(paths);
		invalidateManagementIpReportCache();
		logs.push('已将 registervr.conf 恢复为空模板（version=V1.0、type=VR；uuid/mac 等身份字段为空）');
	} catch (e) {
		const error = `身份模板回写失败，未清除 ONLINE 标记与 agent 缓存，避免用旧 uuid 重新注册: ${
			e instanceof Error ? e.message : String(e)
		}`;
		logs.push(error);
		return { identityWritten: false, finishCleared: false, cacheCleared: false, error };
	}
	const finishCleared = clearAgentRegistrationFinish(paths);
	logs.push(finishCleared ? '已删除 .registration_finish，IBR注册状态变为 OFFLINE' : '本机没有 .registration_finish');

	const firstClear = applyAgentCacheClear(paths, logs, '');
	const vrctl = pokeVrctlAgent();
	const mon = finishCleared ? pokeMonitoringAgent(paths, { allowUnregistered: true }) : false;
	logs.push(
		`已通知 agent 重读身份（vrctl=${vrctl ? '是' : '否'}，monitoring=${mon ? '是' : '否'}）。uuid 需在「端点配置及IBR注册」重新填写并保存后才会再次注册。`,
	);
	logs.push('控制器侧旧 uuid 未主动注销；列表行会随心跳超时变为已停止，或在 SDN Console 删除该实例。');
	const reclear = applyAgentCacheClear(paths, logs, 'poke 后再次');
	const cacheCleared = firstClear && reclear;
	if (cacheCleared) {
		logs.push('已清除 agent checksum 与 download，重注册后可走 first');
	}
	return { identityWritten: true, finishCleared, cacheCleared };
}

export type FactoryResetDeps = {
	listPciNics?: (opts: { rolesConf: any }) => PciNic[];
	stopVbras?: typeof stopVbras;
	startVbras?: typeof startVbras;
	waitForVbrasCliSock?: typeof waitForVbrasCliSock;
	runVbrasCli?: typeof runVbrasCli;
	ensureFrrActive?: typeof ensureFrrActive;
	resetFrrFactoryBaseline?: typeof resetFrrFactoryBaseline;
	resetFactoryDeviceIdentity?: typeof resetFactoryDeviceIdentity;
	rebindPcisToOs?: typeof rebindPcisToOs;
	flushOsInterfaceAddresses?: typeof flushOsInterfaceAddresses;
	ipLinkSet?: typeof ipLinkSet;
	buildNicRolesSnapshot?: typeof buildNicRolesSnapshot;
	applyAgentCacheClear?: typeof applyAgentCacheClear;
	syncDpdkWhitelistFn?: typeof syncVbrasStartupDpdkWhitelist;
	waitForKonfdReady?: typeof waitForKonfdReady;
	sleepMs?: (ms: number) => Promise<void>;
};

export async function runFactoryReset(params: {
	paths: Paths;
	confirm: string;
	clearAgentDownload?: boolean;
	returnToOs?: boolean;
	requestLocalAddress?: string | null;
	mgmtProbeDeps?: MgmtNicProbeDeps;
	deps?: FactoryResetDeps;
}): Promise<{
	ok: boolean;
	logs: string[];
	error?: string;
	agent_all_clean?: boolean;
	vbras_restarted?: boolean;
	degraded?: boolean;
	return_to_os?: boolean;
	rebind_failed?: string[];
}> {
	const returnToOs = params.returnToOs !== false;
	const logs: string[] = [];
	if (String(params.confirm || '').trim() !== FACTORY_RESET_CONFIRM) {
		return {
			ok: false,
			logs,
			error: `请确认口令：在请求中传入 confirm="${FACTORY_RESET_CONFIRM}"`,
		};
	}

	const listPciNicsFn = params.deps?.listPciNics ?? listPciNicsDetailed;
	const stopVbrasFn = params.deps?.stopVbras ?? stopVbras;
	const startVbrasFn = params.deps?.startVbras ?? startVbras;
	const waitSockFn = params.deps?.waitForVbrasCliSock ?? waitForVbrasCliSock;
	const runVbrasCliFn = params.deps?.runVbrasCli ?? runVbrasCli;
	const ensureFrrFn = params.deps?.ensureFrrActive ?? ensureFrrActive;
	const resetFrrFn = params.deps?.resetFrrFactoryBaseline ?? resetFrrFactoryBaseline;
	const resetIdentityFn = params.deps?.resetFactoryDeviceIdentity ?? resetFactoryDeviceIdentity;
	const rebindPcisFn = params.deps?.rebindPcisToOs ?? rebindPcisToOs;
	const flushOsFn = params.deps?.flushOsInterfaceAddresses ?? flushOsInterfaceAddresses;
	const ipLinkSetFn = params.deps?.ipLinkSet ?? ipLinkSet;
	const buildSnapshotFn = params.deps?.buildNicRolesSnapshot ?? buildNicRolesSnapshot;
	const cacheClearFn = params.deps?.applyAgentCacheClear ?? applyAgentCacheClear;
	const syncDpdkFn = params.deps?.syncDpdkWhitelistFn ?? syncVbrasStartupDpdkWhitelist;
	const sleepFn = params.deps?.sleepMs ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

	logs.push('【恢复出厂设置】危险操作：清业务口池与 clish startup，重启 VBRAS，并重置 FRR（frr.conf）。');
	logs.push('将清除 agent checksum 与 download 缓存；重注册后按控制器配置重新落地（不走 all-clean）。');
	if (params.clearAgentDownload) {
		logs.push('忽略 clear_agent_download：出厂默认已清 checksum/download，仍不执行 agent all-clean。');
	}
	logs.push(`非管理口退回 OS: ${returnToOs ? '是' : '否'}`);

	const rolesConf = readNicRolesConf(params.paths);
	const pciNics = listPciNicsFn({ rolesConf });
	const pcis = pciNics.map((x) => x.pci);
	const nextState = loadState(params.paths) as Record<string, unknown>;
	const mgmtCtx = await resolveMgmtProtectionContext({
		paths: params.paths,
		state: nextState,
		pciNics,
		requestLocalAddress: params.requestLocalAddress,
		persistFromSession: false,
		deps: params.mgmtProbeDeps,
	});
	const protectedMgmtSet = new Set(mgmtCtx.protectedMgmtPcis);
	logs.push(`本次出厂保护不退回/不清空的管理口 PCI: ${mgmtCtx.protectedMgmtPcis.join(', ') || '-'}`);

	logs.push('正在停止 VBRAS 服务...');
	const stopRes = stopVbrasFn();
	logs.push(stopRes.ok ? `VBRAS 服务已停止（${stopRes.message}）` : `停止服务失败: ${stopRes.message}`);
	if (!stopRes.ok) {
		console.warn(`[nicAttachLifecycle] runFactoryReset 停止 vbras 失败，中止出厂恢复: ${stopRes.message}`);
		logs.push('错误: VBRAS 仍在运行，拒绝清空 attach/startup（出厂必须先停 VBRAS 再写空 startup 并重启）');
		return {
			ok: false,
			logs,
			error: `VBRAS 停止失败，已中止出厂恢复（未清空接管清单）: ${stopRes.message}`,
			return_to_os: returnToOs,
			rebind_failed: pciNics.map((x) => x.pci).filter((p) => p && !protectedMgmtSet.has(p)),
		};
	}

	const identityReset = resetIdentityFn(params.paths, logs);

	writeStartupConfigFile(params.paths.vbrasCliStartupConf, '!\n');
	logs.push('已清空 startup-config（仅保留分隔符）');

	const frrReset = resetFrrFn(logs, { startAfterReset: false });
	if (!frrReset.ok) {
		return {
			ok: false,
			logs,
			error: '出厂已停 VBRAS 并清空 startup，但 FRR 基线重置失败',
			agent_all_clean: false,
			vbras_restarted: false,
			return_to_os: returnToOs,
			rebind_failed: pciNics.map((x) => x.pci).filter((p) => p && !protectedMgmtSet.has(p)),
		};
	}

	nextState.os_nic_attach_pci = [];
	nextState.os_nic_attach = [];
	nextState.nat_out_ifname = null;
	deleteLegacyStateFields(nextState);
	// 按 §9-2：出厂时仍以保护集护住当前管理口不被反绑或清 IP，落盘后清空 mgmt_pci / mgmt_pcis / control_plane_pci 待下次访问重标
	nextState.mgmt_pci = null;
	nextState.mgmt_pcis = null;
	nextState.control_plane_pci = null;
	clearLastApplyInterfaceIps(nextState, logs);
	if (nextState.last_apply && typeof nextState.last_apply === 'object') {
		nextState.last_apply = {};
		logs.push('已清空 last_apply');
	}
	saveState(params.paths, nextState);
	syncDpdkFn(params.paths, [], logs);
	logs.push('已清空业务口池、NAT 出接口与管理口绑定（mgmt_pci / control_plane_pci 已清空，下次打开页面将重新标定；nics_initialized=false）');

	const nonMgmtPcis = pcis.filter((p) => p && !protectedMgmtSet.has(p));
	let rebindFailed: string[] = [];
	if (returnToOs) {
		const rebound = await rebindPcisFn({
			pcis: nonMgmtPcis,
			mgmtPci: mgmtCtx.effectiveMgmtPci,
			protectedMgmtPcis: mgmtCtx.protectedMgmtPcis,
			rolesConf,
			logs,
		});
		rebindFailed = rebound.failed;
		if (rebindFailed.length) {
			console.warn(`[nicAttachLifecycle] runFactoryReset 退回 OS 未完全成功: ${rebindFailed.join(', ')}`);
			logs.push(`退回 OS 未完全成功: ${rebindFailed.join(', ')}`);
		}
	} else {
		logs.push('未勾选退回 OS：非管理口可能仍为 vfio / 仍在 VPP 侧');
	}

	const pciNicsAfter = listPciNicsFn({ rolesConf: readNicRolesConf(params.paths) });
	const nonMgmt = pciNicsAfter.filter((d) => !protectedMgmtSet.has(d.pci));
	const toFlush = nonMgmt.flatMap((d) => d.ifnames);
	flushOsFn(toFlush, logs);
	if (process.platform !== 'win32') {
		for (const ifn of Array.from(new Set(toFlush))) {
			try {
				ipLinkSetFn({ ifname: ifn, state: 'up' });
				logs.push(`已 up OS 口: ${ifn}`);
			} catch (e) {
				logs.push(`up OS 口失败 ${ifn}: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
	}
	if (returnToOs && toFlush.length === 0 && nonMgmtPcis.length > 0) {
		logs.push('退回后暂无非管理口内核 ifname（可能 rebind 未产生 netdev）');
	}

	try {
		const identity = readNicIdentity(nextState);
		const emptySnap = await buildSnapshotFn({
			pcis: pciNicsAfter.map((x) => x.pci),
			attachPci: [],
			identity,
			existing: rolesConf,
			pciDetails: pciNicsAfter,
			paths: params.paths,
		});
		writeNicRolesConf(params.paths, emptySnap as any);
		logs.push('已重写 nic_roles 快照（无接管业务口；管理口绑定已重置待重标）');
	} catch (e) {
		logs.push(`快照重写: ${e instanceof Error ? e.message : String(e)}`);
	}

	logs.push('正在启动 VBRAS 服务（按空 startup 重放 VPP/clish，并由启动流程统一拉起 FRR）...');
	const startRes = startVbrasFn();
	if (startRes.ok) {
		logs.push('VBRAS 服务启动命令已发送');
	} else {
		logs.push(`启动命令未在时限内确认: ${startRes.message}；继续等待数据面 Socket...`);
	}
	const ready = await waitSockFn(params.paths, 60_000);
	let degraded = false;
	if (!ready) {
		if (!startRes.ok) {
			logs.push('错误: 出厂已清空本地配置，但数据面未能启动；请手工排查后接管业务网卡');
			return {
				ok: false,
				logs,
				error: '出厂状态已清空，但 VBRAS 启动失败',
				agent_all_clean: false,
				vbras_restarted: false,
				return_to_os: returnToOs,
				rebind_failed: rebindFailed,
			};
		}
		degraded = true;
		logs.push('警告: 数据面暂未就绪（出厂状态已生效，可稍后再接管业务网卡）');
	} else {
		logs.push('Socket 已就绪');
		await sleepFn(1000);
		try {
			const ver = await runVbrasCliFn(params.paths, 'show version\n', 5000);
			const s = ver.trim();
			logs.push(s ? `服务响应正常: ${s}` : '服务响应正常');
		} catch (e) {
			logs.push(`CLI 探测: ${e instanceof Error ? e.message : String(e)}`);
		}
		const frrCheck = await ensureFrrFn(logs);
		if (!frrCheck.ok) {
			return {
				ok: false,
				logs,
				error: '出厂已清空本地配置且 VBRAS 已启动，但 FRR 服务启动失败',
				agent_all_clean: false,
				vbras_restarted: true,
				degraded: false,
				return_to_os: returnToOs,
				rebind_failed: rebindFailed,
			};
		}
		const konfdWaitFn =
			params.deps?.waitForKonfdReady ?? (params.deps?.ensureFrrActive ? undefined : waitForKonfdReady);
		if (konfdWaitFn) {
			await konfdWaitFn(logs);
		}
	}

	if (!identityReset.identityWritten) {
		return {
			ok: false,
			logs,
			error: identityReset.error || '出厂已停 VBRAS，但身份模板回写失败',
			agent_all_clean: false,
			vbras_restarted: true,
			degraded,
			return_to_os: returnToOs,
			rebind_failed: rebindFailed,
		};
	}

	const cacheCleared = cacheClearFn(params.paths, logs, '收尾');
	if (!cacheCleared) {
		return {
			ok: false,
			logs,
			error: '出厂已清空本地配置，但未能清除 agent 校验或下载缓存；请重试出厂，勿直接重注册',
			agent_all_clean: false,
			vbras_restarted: true,
			degraded,
			return_to_os: returnToOs,
			rebind_failed: rebindFailed,
		};
	}

	logs.push('出厂恢复完成。设备已回到初始状态。');
	return {
		ok: true,
		logs,
		agent_all_clean: false,
		vbras_restarted: true,
		degraded,
		return_to_os: returnToOs,
		rebind_failed: rebindFailed,
	};
}
