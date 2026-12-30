/** 仪表板与业务网卡管理工具函数：业务口不再区分 WAN/LAN，仅保护管理面 PCI。 */

export type PciNicBrief = {
	pci?: string;
	ifnames?: string[];
	macs?: string[];
	driver?: string;
	vpp_ifname?: string;
};

export type NicRoleRowLike = {
	pci?: string;
	role?: string;
	attached?: boolean;
	mac?: string;
	os?: { name?: string; speed_grade?: string; speed_mbps?: number | null };
	vbras?: { name?: string; ip?: string; ipv6?: string; speed_grade?: string; speed_mbps?: number | null };
};

/** 按 PCI 查找 nic_roles 行（勿用数组下标，顺序可能与 sysfs 枚举不一致） */
export function findNicRoleByPci(roles: NicRoleRowLike[] | null | undefined, pci: string): NicRoleRowLike | undefined {
	const p = pci.trim();
	if (!p) return undefined;
	return (roles ?? []).find((r) => String(r?.pci ?? '').trim() === p);
}

/**
 * 与 VPP `show interface` / vbras CLI 一致：GigabitEthernet2/2/0（无空格）。
 * 槽位为十六进制无前导零：`0000:00:0a.0` → `GigabitEthernet0/a/0`（不是 `0/10/0`）。
 */
export function pciToVbrasIfname(pci: string): string {
	const m = /^([0-9a-fA-F]{4}):([0-9a-fA-F]{2}):([0-9a-fA-F]{2})\.([0-7])$/.exec(pci.trim());
	if (!m) return '';
	const bus = Number.parseInt(m[2], 16).toString(16);
	const dev = Number.parseInt(m[3], 16).toString(16);
	const fn = Number.parseInt(m[4], 10).toString(16);
	return `GigabitEthernet${bus}/${dev}/${fn}`;
}

function firstNonEmptyToken(xs: unknown[] | undefined): string {
	if (!Array.isArray(xs)) return '';
	for (const x of xs) {
		const s = String(x ?? '').trim();
		if (s && s !== '-') return s;
	}
	return '';
}

/**
 * 初始化/扩容下拉标签：有内核网卡名用 ens*；已被 VPP 接管（无 ens*）用 CLISH/VPP 口名，
 * 不要回落到历史 OS 名（否则 WAN/LAN 会仍显示 ens7 而辅助口显示 GigabitEthernet…）。
 */
export function formatPciNicSelectLabel(nic: PciNicBrief | null | undefined, role?: NicRoleRowLike | null): string {
	const pci = String(nic?.pci ?? '').trim();
	const liveIf = firstNonEmptyToken(nic?.ifnames);
	const lastOs = String(role?.os?.name ?? '').trim();
	const vbrasName = String(role?.vbras?.name ?? '').trim();
	const vpp =
		String(nic?.vpp_ifname ?? '').trim() ||
		vbrasName ||
		(pci ? pciToVbrasIfname(pci) : '');
	const mac = firstNonEmptyToken(nic?.macs) || String(role?.mac ?? '').trim();
	const macClean = mac && mac !== '-' ? mac : '';
	const name = liveIf || vpp || lastOs;
	const parts: string[] = [];
	if (name) parts.push(name);
	if (pci) parts.push(pci);
	if (macClean) parts.push(macClean);
	return parts.join(' · ') || pci;
}

/** 汇总受保护的管理口 PCI（优先使用后端返回的 protected_mgmt_pcis，向后兼容仅 mgmt_pci）。 */
export function resolveProtectedMgmtPcis(params: {
	mgmtPci?: string | null;
	controlPlanePci?: string | null;
	protectedMgmtPcis?: (string | null | undefined)[] | null;
}): string[] {
	const set = new Set<string>();
	const mgmt = String(params.mgmtPci ?? '').trim();
	const cp = String(params.controlPlanePci ?? '').trim();
	if (mgmt) set.add(mgmt);
	if (cp) set.add(cp);
	for (const item of params.protectedMgmtPcis ?? []) {
		const p = String(item ?? '').trim();
		if (p) set.add(p);
	}
	return Array.from(set);
}

/** 初始化/扩容候选：排除受保护管理口与已纳入业务清单的 PCI。 */
export function buildUnattachedPciSelectOptions(params: {
	pciNics: PciNicBrief[] | null | undefined;
	mgmtPci: string | null | undefined;
	protectedMgmtPcis?: (string | null | undefined)[] | null;
	attachedPcis: string[] | null | undefined;
	roles?: NicRoleRowLike[] | null;
}): { label: string; value: string }[] {
	const attached = new Set((params.attachedPcis ?? []).map((x) => String(x).trim()).filter(Boolean));
	const protectedMgmt = new Set(
		resolveProtectedMgmtPcis({ mgmtPci: params.mgmtPci, protectedMgmtPcis: params.protectedMgmtPcis }),
	);
	const out: { label: string; value: string }[] = [];
	for (const n of params.pciNics ?? []) {
		const pci = String(n?.pci ?? '').trim();
		if (!pci || protectedMgmt.has(pci) || attached.has(pci)) continue;
		out.push({
			value: pci,
			label: formatPciNicSelectLabel(n, findNicRoleByPci(params.roles, pci)),
		});
	}
	return out;
}

export function normalizeIp(s: unknown) {
	const t = typeof s === 'string' ? s.trim() : '';
	if (!t || t === '-') return '';
	return t;
}

/** 与仪表板 net_overview 对齐：优先展示 IP，再 nic_roles，再 last_apply */
export function resolveNicDisplayIp(
	netOverviewIp: unknown,
	vbrasConfIp: unknown,
	lastApplyIp?: unknown,
): string {
	return normalizeIp(netOverviewIp) || normalizeIp(vbrasConfIp) || normalizeIp(lastApplyIp);
}

function isIpv6LinkLocalToken(p: string): boolean {
	const addr = p.split('/')[0]?.toLowerCase() ?? '';
	return addr === 'fe80' || addr.startsWith('fe80:');
}

export function splitIpFamilies(field: unknown): { v4: string; v6: string } {
	const raw = normalizeIp(field);
	if (!raw) return { v4: '', v6: '' };
	const parts = raw
		.split(/[,\s]+/)
		.map((s) => s.trim())
		.filter(Boolean);
	const v4 = parts.filter((p) => p.includes('.') && !p.includes(':')).join(', ');
	const v6 = parts.filter((p) => p.includes(':') && !isIpv6LinkLocalToken(p)).join(', ');
	return { v4, v6 };
}

export function resolveNicDisplayIpByFamily(family: 'v4' | 'v6', ...sources: unknown[]): string {
	for (const s of sources) {
		const split = splitIpFamilies(s);
		const v = family === 'v4' ? split.v4 : split.v6;
		if (v) return v.split(',')[0]!.trim();
	}
	return '';
}

type NicSpeedSide = { speed_grade?: string; speed_mbps?: number | null };

function resolveNicSpeedLabel(
	side: NicSpeedSide | null | undefined,
	fallback?: { speed_grade?: string; speed_mbps?: number | null; rate?: string },
): string {
	if (side?.speed_grade && side.speed_grade !== 'unknown') return side.speed_grade;
	if (typeof side?.speed_mbps === 'number' && side.speed_mbps > 0) return `${side.speed_mbps} Mb/s`;
	if (fallback?.speed_grade && fallback.speed_grade !== 'unknown') return fallback.speed_grade;
	if (typeof fallback?.speed_mbps === 'number' && fallback.speed_mbps > 0) return `${fallback.speed_mbps} Mb/s`;
	if (fallback?.rate && fallback.rate !== '-') return fallback.rate;
	return '';
}

/** 仪表板网卡快照一行：PCI + 速率（优先 nic_roles，回退实时 link） */
export function formatNicSnapshotLine(params: {
	pci?: string;
	isVpp: boolean;
	roles?: NicRoleRowLike[] | null;
	link?: NicSpeedSide;
	rate?: string;
}): string {
	const bits: string[] = [];
	if (params.pci) bits.push(`PCI ${params.pci}`);
	const row = findNicRoleByPci(params.roles, params.pci ?? '');
	const side = params.isVpp ? row?.vbras : row?.os;
	const speed = resolveNicSpeedLabel(side, { ...params.link, rate: params.rate });
	if (speed) bits.push(speed);
	return bits.join(' · ');
}

export type ProtectedMgmtStatusLike = {
	pci_nics?: PciNicBrief[] | null;
	mgmt_pci?: string | null;
	mgmt_pci_locked?: boolean;
	control_plane_pci?: string | null;
	mgmt_route_pcis?: string[] | null;
	session_mgmt_pcis?: string[] | null;
	session_local_ip?: string | null;
	protected_mgmt_pcis?: string[] | null;
	reported_management_ip?: string | null;
	os_nic_state?: Record<string, { ipv4?: string; state?: string }>;
	nic_roles?: { roles?: NicRoleRowLike[] } | null;
};

export type ProtectedMgmtEntry = {
	pci: string;
	osIfname: string;
	label: string;
	mac: string;
	tagText: string;
	tagColor?: string;
	ip: string;
	ipPlain: string;
	note: string | null;
	isCurrentAccessOnly: boolean;
	isMgmt: boolean;
	isControlPlane: boolean;
	isRouteOnly: boolean;
};

/** 去除 IP 地址后的 /CIDR 掩码，仅保留纯 IP（用于访问地址提示）。 */
export function stripCidrMask(raw: string | null | undefined): string {
	const s = String(raw ?? '').trim();
	if (!s || s === '-') return '';
	return s.split('/')[0]?.trim() ?? '';
}

/** 汇总所有受保护管理网卡条目（兼容单口、双口分离、当前访问口及静态路由绑定口）。 */
export function buildProtectedMgmtEntries(
	status: ProtectedMgmtStatusLike | null | undefined,
): ProtectedMgmtEntry[] {
	if (!status) return [];
	const mgmtPci = String(status.mgmt_pci ?? '').trim() || null;
	const controlPlanePci = String(status.control_plane_pci ?? '').trim() || null;
	const roles = status.nic_roles?.roles ?? [];
	const pciNics = status.pci_nics ?? [];
	const protectedPcis = resolveProtectedMgmtPcis({
		mgmtPci,
		controlPlanePci,
		protectedMgmtPcis: status.protected_mgmt_pcis,
	});
	const isSeparatedMgmt = Boolean(mgmtPci && controlPlanePci && controlPlanePci !== mgmtPci);
	const sessionSet = new Set(
		(Array.isArray(status.session_mgmt_pcis) ? status.session_mgmt_pcis : [])
			.map((p) => String(p ?? '').trim())
			.filter(Boolean),
	);
	const routeSet = new Set(
		(Array.isArray(status.mgmt_route_pcis) ? status.mgmt_route_pcis : [])
			.map((p) => String(p ?? '').trim())
			.filter(Boolean),
	);

	const mgmtNic = mgmtPci ? pciNics.find((x) => String(x?.pci ?? '').trim() === mgmtPci) : undefined;
	const mgmtRole = mgmtPci ? findNicRoleByPci(roles, mgmtPci) : undefined;
	const mgmtOsIfname = firstNonEmptyToken([...(mgmtNic?.ifnames ?? []), mgmtRole?.os?.name]);
	const mgmtRawIp =
		(mgmtOsIfname ? String(status.os_nic_state?.[mgmtOsIfname]?.ipv4 ?? '').trim() : '') ||
		String(status.reported_management_ip ?? '').trim();
	const mgmtDisplayIpPlain = stripCidrMask(mgmtRawIp);

	return protectedPcis.map((pci) => {
		const nic = pciNics.find((x) => String(x?.pci ?? '').trim() === pci);
		const role = findNicRoleByPci(roles, pci);
		const osIfname = firstNonEmptyToken([...(nic?.ifnames ?? []), role?.os?.name]);
		const mac = firstNonEmptyToken([...(nic?.macs ?? []), role?.mac]) || '-';
		const isMgmt = pci === mgmtPci;
		const isControlPlane = Boolean(controlPlanePci && pci === controlPlanePci && pci !== mgmtPci);
		const isSession = sessionSet.has(pci) && !isMgmt && !isControlPlane;
		const isRouteOnly = routeSet.has(pci) && !isMgmt && !isControlPlane && !isSession;

		let ip = osIfname ? String(status.os_nic_state?.[osIfname]?.ipv4 ?? '').trim() : '';
		if (!ip && (isMgmt || isControlPlane)) {
			ip = String(status.reported_management_ip ?? '').trim();
		}
		if (!ip && (isSession || (!isMgmt && !isControlPlane && !isRouteOnly))) {
			ip = String(status.session_local_ip ?? '').trim();
		}
		const ipPlain = stripCidrMask(ip);

		let tagText = '当前访问口 / 系统保护';
		let tagColor: string | undefined = 'cyan';
		let note: string | null = null;
		let isCurrentAccessOnly = false;

		if (isMgmt) {
			tagText = isSeparatedMgmt ? '访问管理口' : '管理口';
			tagColor = undefined;
		} else if (isControlPlane) {
			tagText = '控制器通信口';
			tagColor = 'blue';
		} else if (isSession) {
			tagText = '当前访问口';
			tagColor = 'cyan';
			isCurrentAccessOnly = true;
			note = `当前页面正通过此网口${ipPlain ? `（${ipPlain}）` : ''}访问，已自动保护以防操作后失联；如需将其接管为业务网卡，请改用管理口地址${mgmtDisplayIpPlain ? `（${mgmtDisplayIpPlain}）` : ''}访问本页。`;
		} else if (isRouteOnly) {
			tagText = '管理路由口';
			tagColor = 'purple';
			note = '已配置管理静态路由，如需释放请在下方「管理口静态路由」删除对应路由。';
		} else {
			isCurrentAccessOnly = true;
			note = `当前页面正通过此网口${ipPlain ? `（${ipPlain}）` : ''}访问，已自动保护以防操作后失联；如需将其接管为业务网卡，请改用管理口地址${mgmtDisplayIpPlain ? `（${mgmtDisplayIpPlain}）` : ''}访问本页。`;
		}

		return {
			pci,
			osIfname: osIfname || '-',
			label: formatPciNicSelectLabel(nic ?? { pci }, role),
			mac,
			tagText,
			tagColor,
			ip,
			ipPlain,
			note,
			isCurrentAccessOnly,
			isMgmt,
			isControlPlane,
			isRouteOnly,
		};
	});
}
