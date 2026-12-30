/**
 * 业务网卡删口精确占用探测与控制器 .bak 存在性检测（统一真源）。
 * - 干净的 `interface GigabitEthernet X/Y/Z` + `no shutdown` / `shutdown` 不算占用。
 * - 命中 IPv4/IPv6（含 dhcp / nd proxy）、VRF、VRRP、ACL、NAT、IPsec/crypto、子接口、静态路由 dev 或 agent `.bak` 引用时标为 in_use。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseVbrasShowInterfaceAddress } from '../../nicRolesSnapshot.js';
import { normalizeVppCliIfname } from '../../pciVpp.js';
import { runVbrasCli } from '../../vbrasCli.js';
import type { Paths } from '../../vrwizard.js';
import { runClishStdin } from '../forwarding/clishCsm.js';
import { agentConfigFiles } from '../forwarding/routesAndIfaces.js';
import { pciToClishIfaceName } from './startupConfigMerge.js';

export type RemoveNicOccupation = {
	pci: string;
	ifname: string;
	in_use: boolean;
	managed_by_controller: boolean;
	subinterfaces: string[];
	reasons: string[];
};

/** 真实存在于 `/rhos/etc/agent/download/*.bak` 的文件名列表（供锁屏警示与删口探测共用）。 */
export function detectControllerBakFiles(paths: Paths): string[] {
	try {
		return agentConfigFiles(paths).map((p) => path.basename(p));
	} catch {
		return [];
	}
}

function normIfKey(name: string): string {
	return name.trim().replace(/\s+/g, '').toLowerCase();
}

function matchesIfOrSub(candidate: string, targetKey: string): 'exact' | 'sub' | null {
	const ck = normIfKey(candidate);
	if (!ck || !targetKey) return null;
	if (ck === targetKey) return 'exact';
	if (ck.startsWith(`${targetKey}.`) && /^\.\d+$/.test(ck.slice(targetKey.length))) return 'sub';
	return null;
}

function addUnique(list: string[], value: string): void {
	const v = value.trim();
	if (v && !list.includes(v)) list.push(v);
}

/**
 * 纯函数：分析 `do show running-config` 文本中某物理口及其子接口是否存在真实业务占用。
 * 干净的 `no shutdown` / `shutdown` 不计入占用。
 */
export function analyzeRunningConfigOccupation(
	runningOutput: string,
	targetIfname: string,
): { inUse: boolean; subinterfaces: string[]; reasons: string[] } {
	const targetKey = normIfKey(targetIfname);
	const subinterfaces: string[] = [];
	const reasons: string[] = [];
	if (!targetKey || !runningOutput) return { inUse: false, subinterfaces, reasons };

	let currentIf: string | null = null;
	let currentMatch: 'exact' | 'sub' | null = null;
	const lines = runningOutput.replace(/\r\n/g, '\n').split('\n');

	for (const raw of lines) {
		const isIndented = /^\s/.test(raw);
		const trimmed = raw.trim();
		if (!trimmed) continue;
		if (trimmed === '!') {
			currentIf = null;
			currentMatch = null;
			continue;
		}
		if (!isIndented) {
			currentIf = null;
			currentMatch = null;
			if (/^interface\s+/i.test(trimmed)) {
				const hdrName = trimmed.replace(/^interface\s+/i, '').trim().replace(/\s+/g, ' ');
				const hit = matchesIfOrSub(hdrName, targetKey);
				if (hit) {
					currentIf = hdrName;
					currentMatch = hit;
					if (hit === 'sub') {
						addUnique(subinterfaces, hdrName);
						addUnique(reasons, `存在子接口 ${hdrName}`);
					}
				}
				continue;
			}
			// 顶层静态路由 dev 引用（例如 `ip route 0.0.0.0/0 dev GigabitEthernet 0/a/0 priority 100`）
			const routeDevMatch = /^(?:ip|ipv6)\s+route\b.*\bdev\s+(GigabitEthernet\s*[0-9a-fA-F]+\/[0-9a-fA-F]+\/[0-9a-fA-F]+(?:\.\d+)?)/i.exec(
				trimmed,
			);
			if (routeDevMatch) {
				const devName = routeDevMatch[1]!.trim().replace(/\s+/g, ' ');
				const hit = matchesIfOrSub(devName, targetKey);
				if (hit) {
					addUnique(reasons, `静态路由引用 (${trimmed})`);
				}
			}
			continue;
		}
		if (!currentIf || !currentMatch) continue;
		const lower = trimmed.toLowerCase();
		if (lower === 'no shutdown' || lower === 'shutdown') continue;
		const prefix = currentMatch === 'sub' ? `子接口 ${currentIf}: ` : '';
		if (/^ip\s+address\s+dhcp\b/i.test(trimmed)) {
			addUnique(reasons, `${prefix}DHCP 地址`);
		} else if (/^ip\s+address\s+/i.test(trimmed)) {
			addUnique(reasons, `${prefix}IPv4 ${trimmed}`);
		} else if (/^ipv6\s+address\s+/i.test(trimmed)) {
			addUnique(reasons, `${prefix}IPv6 ${trimmed}`);
		} else if (/^ipv6\s+nd\s+proxy\b/i.test(trimmed)) {
			addUnique(reasons, `${prefix}IPv6 ND Proxy`);
		} else if (/^vrf\s+/i.test(trimmed) && !/^vrf\s+enable\b/i.test(trimmed)) {
			addUnique(reasons, `${prefix}VRF 绑定 (${trimmed})`);
		} else if (/^vrrp\b/i.test(trimmed)) {
			addUnique(reasons, `${prefix}VRRP 配置`);
		} else if (/^(?:acl|ip\s+access-group|ipv6\s+access-group)\b/i.test(trimmed)) {
			addUnique(reasons, `${prefix}ACL 绑定 (${trimmed})`);
		} else if (/^nat\b/i.test(trimmed)) {
			addUnique(reasons, `${prefix}NAT 配置 (${trimmed})`);
		} else if (/^(?:ipsec|crypto)\b/i.test(trimmed)) {
			addUnique(reasons, `${prefix}IPsec 配置 (${trimmed})`);
		}
	}

	return {
		inUse: reasons.length > 0 || subinterfaces.length > 0,
		subinterfaces,
		reasons,
	};
}

function walkJsonForIfRefs(
	node: unknown,
	targetKey: string,
	filename: string,
	subinterfaces: string[],
	reasons: string[],
): void {
	if (!node) return;
	if (typeof node === 'string') {
		const hit = matchesIfOrSub(node, targetKey);
		if (hit === 'sub') {
			addUnique(subinterfaces, node.trim().replace(/\s+/g, ' '));
			addUnique(reasons, `控制器配置(${filename})引用子接口 ${node.trim()}`);
		} else if (hit === 'exact') {
			addUnique(reasons, `控制器配置(${filename})引用接口 ${node.trim()}`);
		}
		return;
	}
	if (Array.isArray(node)) {
		for (const item of node) walkJsonForIfRefs(item, targetKey, filename, subinterfaces, reasons);
		return;
	}
	if (typeof node === 'object') {
		for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
			// 仅关注已知引用接口的键与对象数组，避免无关文本误报
			if (
				k === 'name' ||
				k === 'dev' ||
				k === 'ifName' ||
				k === 'wanName' ||
				k === 'wanDev' ||
				k === 'lanName' ||
				k === 'lanDev' ||
				k === 'interface' ||
				k === 'wan_interface' ||
				k === 'lan_interface' ||
				k === 'interfaces' ||
				k === 'subinterfaces' ||
				k.startsWith('interfaces_') ||
				k.startsWith('subinterfaces_') ||
				k === 'ipv4_route' ||
				k === 'ipv6_route' ||
				k === 'pe' ||
				k === 'ce' ||
				k === 'publicConfig' ||
				k === 'lanConfig' ||
				k === 'ipsec_preset' ||
				k === '_towerHubInventory' ||
				k === 'vrrp' ||
				k === 'acl' ||
				k === 'nat' ||
				k === 'ipsec' ||
				k === 'wan' ||
				k === 'lan' ||
				k === 'content'
			) {
				walkJsonForIfRefs(v, targetKey, filename, subinterfaces, reasons);
			}
		}
	}
}

/** 纯函数：扫描控制器 `.bak` JSON 对象，判定是否引用指定物理口或子接口。 */
export function analyzeControllerBakOccupation(
	bakFiles: Array<{ filename: string; content: unknown }>,
	targetIfname: string,
): { managedByController: boolean; subinterfaces: string[]; reasons: string[] } {
	const targetKey = normIfKey(targetIfname);
	const subinterfaces: string[] = [];
	const reasons: string[] = [];
	if (!targetKey || bakFiles.length === 0) {
		return { managedByController: false, subinterfaces, reasons };
	}

	for (const f of bakFiles) {
		if (!f?.content) continue;
		walkJsonForIfRefs(f.content, targetKey, f.filename, subinterfaces, reasons);
	}
	return {
		managedByController: reasons.length > 0 || subinterfaces.length > 0,
		subinterfaces,
		reasons,
	};
}

function readRealControllerBaks(paths: Paths): Array<{ filename: string; content: unknown }> {
	const files = agentConfigFiles(paths);
	const out: Array<{ filename: string; content: unknown }> = [];
	for (const fp of files) {
		try {
			const raw = fs.readFileSync(fp, 'utf8');
			out.push({ filename: path.basename(fp), content: JSON.parse(raw) });
		} catch {
			/* ignore corrupt bak */
		}
	}
	return out;
}

/** 对待移除 PCI 列表执行完整占用探测（running-config + VPP 地址表 + 控制器 .bak）。 */
export async function probeRemovePcisOccupation(
	paths: Paths,
	removePcis: string[],
	deps?: {
		runningOutput?: string;
		vppAddressOutput?: string;
		bakFiles?: Array<{ filename: string; content: unknown }>;
	},
): Promise<RemoveNicOccupation[]> {
	if (removePcis.length === 0) return [];

	let running = deps?.runningOutput ?? '';
	if (deps?.runningOutput === undefined) {
		try {
			const res = await runClishStdin('do show running-config', paths);
			if (res.ok) running = res.output;
		} catch {
			running = '';
		}
	}

	let vppAddrMap = new Map<string, { state: string; ips: string[] }>();
	if (deps?.vppAddressOutput !== undefined) {
		vppAddrMap = parseVbrasShowInterfaceAddress(deps.vppAddressOutput);
	} else {
		try {
			const raw = await runVbrasCli(paths, 'show interface address\n', 8000);
			vppAddrMap = parseVbrasShowInterfaceAddress(raw);
		} catch {
			vppAddrMap = new Map();
		}
	}

	const bakFiles = deps?.bakFiles ?? readRealControllerBaks(paths);

	const out: RemoveNicOccupation[] = [];
	for (const pciRaw of removePcis) {
		const pci = String(pciRaw ?? '').trim();
		if (!pci) continue;
		let ifname = '';
		try {
			ifname = pciToClishIfaceName(pci);
		} catch {
			ifname = '';
		}
		if (!ifname) {
			out.push({ pci, ifname: pci, in_use: false, managed_by_controller: false, subinterfaces: [], reasons: [] });
			continue;
		}

		const rcOcc = analyzeRunningConfigOccupation(running, ifname);
		const bakOcc = analyzeControllerBakOccupation(bakFiles, ifname);
		const subinterfaces = [...rcOcc.subinterfaces];
		for (const s of bakOcc.subinterfaces) addUnique(subinterfaces, s);
		const reasons = [...rcOcc.reasons];
		for (const r of bakOcc.reasons) addUnique(reasons, r);

		// 兜底：VPP 地址表上仍存在 L3 地址（防止 running-config 缺段但数据面残留 IP）
		const compact = ifname.replace(/\s+/g, '');
		const vppHit = vppAddrMap.get(compact) ?? vppAddrMap.get(normalizeVppCliIfname(compact)) ?? vppAddrMap.get(ifname);
		if (vppHit?.ips?.length) {
			for (const ip of vppHit.ips) {
				if (/^fe80:/i.test(ip)) continue;
				addUnique(reasons, `VPP 数据面地址 ${ip}`);
			}
		}

		out.push({
			pci,
			ifname,
			in_use: reasons.length > 0 || subinterfaces.length > 0 || bakOcc.managedByController,
			managed_by_controller: bakOcc.managedByController,
			subinterfaces,
			reasons,
		});
	}
	return out;
}
