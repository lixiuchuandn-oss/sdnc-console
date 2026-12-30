import { API_BASE_URL, getAuthHeaders, apiPost, apiRequest, apiDelete } from './api';

export type IbrDeviceSelfcheckResult = {
	ok: boolean;
	reasons?: string[];
	checks?: Array<{ name: string; status: 'pass' | 'warning' | 'fail'; detail: string }>;
	raw?: string;
	error?: string;
};

export type IbrDevicePingResult = {
	ok: boolean;
	target: string;
	repeat: number;
	stats: { sent: number | null; received: number | null; packetLoss: string | null };
	raw: string;
	command: string;
	error?: string;
};

export type IbrDeviceNicRoleRow = {
	pci?: string;
	role?: string;
	attached?: boolean;
	os?: { name?: string; ip?: string; state?: string; speed_grade?: string; speed_mbps?: number | null };
	vbras?: {
		name?: string;
		ip?: string;
		state?: string;
		gateway?: string | null;
		speed_grade?: string;
		speed_mbps?: number | null;
	};
};

export type IbrDeviceNetLink = {
	speed_mbps?: number | null;
	speed_grade?: string;
	duplex?: string;
	mtu?: number | null;
	carrier?: boolean | null;
	driver?: string;
};

export type IbrDeviceNetEntry = {
	role?: 'mgmt' | 'control_plane' | 'dataplane';
	attached?: boolean;
	source?: 'os' | 'vpp';
	name?: string;
	ip?: string;
	gateway?: string | null;
	rate?: string;
	display?: string;
	link?: IbrDeviceNetLink;
	pci?: string;
	os_ifname?: string | null;
	identity_missing?: boolean;
};

export type IbrDevicePciNicBrief = {
	pci?: string;
	ifnames?: string[];
	macs?: string[];
	driver?: string;
	vpp_bound?: boolean;
	os_resident?: boolean;
};

export type IbrDeviceStatusResp = {
	pci_nics?: IbrDevicePciNicBrief[];
	mgmt_pci?: string | null;
	mgmt_pci_locked?: boolean;
	control_plane_pci?: string | null;
	mgmt_route_pcis?: string[] | null;
	session_mgmt_pcis?: string[] | null;
	session_local_ip?: string | null;
	protected_mgmt_pcis?: string[] | null;
	mgmt_separated?: boolean;
	reported_management_ip?: string | null;
	nics_initialized?: boolean;
	os_nic_attach_pci?: string[] | null;
	os_nic_state?: Record<string, { ipv4?: string; state?: string }>;
	net_overview?: {
		mgmt?: IbrDeviceNetEntry;
		control_plane?: IbrDeviceNetEntry | null;
		session_access?: IbrDeviceNetEntry[];
		dataplane?: IbrDeviceNetEntry[];
	};
	net_init_ok?: boolean;
	controller_managed_bak?: boolean;
	controller_bak_files?: string[];
	nic_roles?: { roles?: IbrDeviceNicRoleRow[] } | null;
	vbras_running?: boolean;
	vr_name?: string;
	vbras_process?: {
		service?: string;
		active_state?: string;
		main_pid?: string;
		tasks?: string;
		memory?: string;
	} | null;
	system_info?: { hostname: string; platform: string; arch: string; kernel: string; node: string };
	os_name?: string;
	stats?: {
		cpu: number;
		cpu_count?: number;
		mem: number;
		disk: number;
		uptime: string;
		load_1: number;
		load_5: number;
		load_15: number;
	};
	version?: string;
	cli_ok?: boolean;
	cli_error?: string | null;
	trace_id?: string;
	degraded?: string[];
	sdnc_console_base?: string | null;
	sdnc_csmctl_address?: string | null;
	compute_tower_base?: string | null;
	ai_soc_base?: string | null;
	/** @deprecated 与 compute_tower_base 相同 */
	tower_base?: string | null;
	/** @deprecated 与 sdnc_csmctl_address 相同 */
	sdwan_manageip?: string | null;
	service_reachability?: {
		pending?: boolean;
		sdnc_console?: boolean | null;
		sdnc_csmctl?: boolean | null;
		compute_tower?: boolean | null;
		aisoc?: boolean | null;
		/** @deprecated 与 compute_tower 相同 */
		tower?: boolean | null;
		/** @deprecated 与 sdnc_csmctl 相同 */
		sdwan?: boolean | null;
		checked_at?: number;
	};
};

export type IbrDeviceInterfaceIpRow = {
	pci: string;
	ifname: string;
	mode: 'static' | 'dhcp';
	ipv4: string;
	ipv6: string;
	state: string;
	speed_grade: string;
	speed_mbps: number | null;
};

export type IbrDeviceInterfacesIpResp = {
	ok: boolean;
	nics_initialized: boolean;
	interfaces: IbrDeviceInterfaceIpRow[];
	default_gateway: string;
	controller_managed_bak: boolean;
	controller_bak_files: string[];
	error?: string;
};

export type IbrDeviceRemoveNicOccupation = {
	pci: string;
	ifname: string;
	in_use: boolean;
	managed_by_controller: boolean;
	subinterfaces: string[];
	reasons: string[];
};

export type IbrDeviceNicPoolPreviewResult = {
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
	occupations: IbrDeviceRemoveNicOccupation[];
	has_in_use_removals: boolean;
	config_content: string;
	preview_note: string;
	warnings: string[];
};

export type IbrDeviceNicPoolApplyResult = {
	ok: boolean;
	logs?: string[];
	attach_pci?: string[];
	add_pcis?: string[];
	remove_pcis?: string[];
	in_use_blocked?: boolean;
	occupations?: IbrDeviceRemoveNicOccupation[];
	vbras_restarted?: boolean;
	requires_vbras_restart?: boolean;
	error?: string;
};

export type IbrDeviceApplyResult = {
	ok: boolean;
	logs?: string[];
	error?: string;
};

function unwrapData<T>(payload: unknown): T {
	if (payload && typeof payload === 'object' && 'data' in payload) {
		return (payload as { data: T }).data;
	}
	return payload as T;
}

export async function fetchIbrDeviceSelfcheck(
	vrUuid: string,
): Promise<IbrDeviceSelfcheckResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/ops/selfcheck`,
		{},
	);
	return unwrapData<IbrDeviceSelfcheckResult>(res);
}

export async function fetchIbrDevicePing(
	vrUuid: string,
	body: { target: string; repeat?: number },
): Promise<IbrDevicePingResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/ops/connectivity/ping`,
		body,
	);
	return unwrapData<IbrDevicePingResult>(res);
}

export async function fetchIbrDeviceLogs(vrUuid: string): Promise<string> {
	const url = `${API_BASE_URL}/api/vr-instances/${encodeURIComponent(vrUuid)}/device/ops/logs`;
	const res = await fetch(url, {
		method: 'GET',
		headers: getAuthHeaders(),
	});
	if (!res.ok) {
		const text = await res.text();
		throw new Error(text.trim() || `HTTP ${res.status}`);
	}
	return res.text();
}

export async function fetchIbrDeviceStatus(
	vrUuid: string,
	options?: { skipCache?: boolean; timeoutMs?: number },
): Promise<IbrDeviceStatusResp> {
	const timeoutMs =
		typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
			? Math.round(options.timeoutMs)
			: null;
	const qs = timeoutMs ? `?timeout_ms=${timeoutMs}` : '';
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/status${qs}`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrDeviceStatusResp>(res);
}

export async function fetchIbrDeviceInterfacesIp(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrDeviceInterfacesIpResp> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/interfaces/ip`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrDeviceInterfacesIpResp>(res);
}

export async function applyIbrDeviceInterfacesIp(
	vrUuid: string,
	body: {
		interfaces: Array<{ pci: string; mode: 'static' | 'dhcp'; ipv4?: string; ipv6?: string }>;
		default_gateway?: string | null;
	},
): Promise<IbrDeviceApplyResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/interfaces/ip/apply`,
		body,
	);
	return unwrapData<IbrDeviceApplyResult>(res);
}

export async function previewIbrDeviceNicPool(
	vrUuid: string,
	body: { target_pcis: string[] },
): Promise<IbrDeviceNicPoolPreviewResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/nics/pool/preview`,
		body,
	);
	return unwrapData<IbrDeviceNicPoolPreviewResult>(res);
}

export async function applyIbrDeviceNicPool(
	vrUuid: string,
	body: { target_pcis: string[]; force_clean_in_use?: boolean },
): Promise<IbrDeviceNicPoolApplyResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/nics/pool/apply`,
		body,
		{ enableRetry: false },
	);
	return unwrapData<IbrDeviceNicPoolApplyResult>(res);
}

export type IbrDeviceAgentStatus = {
	agent_base?: string;
	download_dir?: string;
	registration_finish?: boolean;
	download_files?: string[];
	vr_conf?: unknown;
	netjson?: unknown;
	netjson_keys?: string[];
	trace_id?: string;
	error?: string;
};

export async function fetchIbrDeviceAgentStatus(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrDeviceAgentStatus> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/ops/agent/status`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrDeviceAgentStatus>(res);
}

export type IbrDeviceVbrasOpResult = {
	ok?: boolean;
	message?: string;
	error?: string;
	logs?: string[];
	[key: string]: unknown;
};

export async function runIbrDeviceVbrasOp(
	vrUuid: string,
	kind: 'start' | 'stop' | 'restart',
): Promise<IbrDeviceVbrasOpResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/ops/vbras/${kind}`,
		{},
		{ enableRetry: false },
	);
	return unwrapData<IbrDeviceVbrasOpResult>(res);
}

export type IbrForwardingRouteRow = {
	raw: string;
	protocol: string;
	prefix: string;
	next_hop: string;
	interface: string;
};

export type IbrForwardingRoutesResult = {
	routes?: IbrForwardingRouteRow[];
	raw_output?: string;
	error?: string;
	ok?: boolean;
	output?: string;
};

export async function fetchIbrForwardingRoutes(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrForwardingRoutesResult> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/routes`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrForwardingRoutesResult>(res);
}

export async function addIbrForwardingRoute(
	vrUuid: string,
	body: { dst: string; gw: string; vrf_id?: string },
): Promise<IbrForwardingRoutesResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/routes`,
		body,
		{ enableRetry: false },
	);
	return unwrapData<IbrForwardingRoutesResult>(res);
}

export async function deleteIbrForwardingRoute(
	vrUuid: string,
	body: { dst: string; gw: string; vrf_id?: string },
): Promise<IbrForwardingRoutesResult> {
	const res = await apiDelete(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/routes`,
		body,
	);
	return unwrapData<IbrForwardingRoutesResult>(res);
}

export async function fetchIbrForwardingIpv6Routes(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrForwardingRoutesResult> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/routes/ipv6`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrForwardingRoutesResult>(res);
}

export async function addIbrForwardingIpv6Route(
	vrUuid: string,
	body: { dst: string; gw: string; vrf_id?: string },
): Promise<IbrForwardingRoutesResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/routes/ipv6`,
		body,
		{ enableRetry: false },
	);
	return unwrapData<IbrForwardingRoutesResult>(res);
}

export async function deleteIbrForwardingIpv6Route(
	vrUuid: string,
	body: { dst: string; gw: string; vrf_id?: string },
): Promise<IbrForwardingRoutesResult> {
	const res = await apiDelete(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/routes/ipv6`,
		body,
	);
	return unwrapData<IbrForwardingRoutesResult>(res);
}

export type IbrBgpNeighborRow = {
	id?: string;
	neighbor: string;
	v?: string;
	as: string;
	msg_rcvd?: string;
	msg_sent?: string;
	up_down?: string;
	state: string;
	pfx_rcd?: string;
	pfx_snt?: string;
	desc?: string;
	vrf?: string;
	afi?: string;
	section?: string;
};

export type IbrForwardingBgpSummaryResult = {
	raw?: string;
	neighbors?: IbrBgpNeighborRow[];
	cloud?: unknown[];
	error?: string;
};

export async function fetchIbrForwardingBgpSummary(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrForwardingBgpSummaryResult> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/bgp/summary`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrForwardingBgpSummaryResult>(res);
}

export type IbrForwardingSrv6Result = {
	raw?: string;
	cloud?: unknown[];
	error?: string;
};

export async function fetchIbrForwardingSrv6Status(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrForwardingSrv6Result> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/srv6`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrForwardingSrv6Result>(res);
}

export type IbrForwardingVrrpResult = {
	raw?: string;
	groups?: unknown[];
	cloud?: unknown[];
	error?: string;
	instancesRaw?: string;
	groupsRaw?: string;
};

export async function fetchIbrForwardingVrrp(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrForwardingVrrpResult> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/vrrp`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrForwardingVrrpResult>(res);
}

export type IbrForwardingRunningConfigResult = {
	raw?: string;
	error?: string;
};

export async function fetchIbrForwardingRunningConfig(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrForwardingRunningConfigResult> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/running-config`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrForwardingRunningConfigResult>(res);
}

export type IbrForwardingAclRow = {
	id: string;
	count: number;
	rule_count?: number;
};

export type IbrForwardingAclsResult = {
	acls?: IbrForwardingAclRow[];
	error?: string;
	ok?: boolean;
	output?: string;
};

export type IbrForwardingAclRuleRow = {
	rule_id: string;
	action: string;
	details: string;
	raw: string;
};

export type IbrForwardingAclRulesResult = {
	rules?: IbrForwardingAclRuleRow[];
	applied_interfaces?: Array<{ interface: string; direction: string }>;
	raw_output?: string;
	config_status?: string;
	interface_applied?: boolean;
	running_rules_present?: boolean;
	error?: string;
	ok?: boolean;
	output?: string;
};

export async function fetchIbrForwardingAcls(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrForwardingAclsResult> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/acls`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrForwardingAclsResult>(res);
}

export async function fetchIbrForwardingAclRules(
	vrUuid: string,
	aclId: string,
	options?: { skipCache?: boolean },
): Promise<IbrForwardingAclRulesResult> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/acl/${encodeURIComponent(aclId)}/rules`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrForwardingAclRulesResult>(res);
}

export async function createIbrForwardingAcl(
	vrUuid: string,
	body: { acl_id: string },
): Promise<IbrForwardingAclsResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/acl`,
		body,
	);
	return unwrapData<IbrForwardingAclsResult>(res);
}

export async function deleteIbrForwardingAcl(
	vrUuid: string,
	body: { acl_id: string },
): Promise<IbrForwardingAclsResult> {
	const res = await apiDelete(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/acl`,
		body,
	);
	return unwrapData<IbrForwardingAclsResult>(res);
}

export async function configIbrForwardingAclRule(
	vrUuid: string,
	body: Record<string, unknown>,
): Promise<IbrForwardingAclRulesResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/acl/rule`,
		body,
	);
	return unwrapData<IbrForwardingAclRulesResult>(res);
}

export async function deleteIbrForwardingAclRule(
	vrUuid: string,
	body: { acl_id: string; rule_id: string },
): Promise<IbrForwardingAclRulesResult> {
	const res = await apiDelete(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/acl/rule`,
		body,
	);
	return unwrapData<IbrForwardingAclRulesResult>(res);
}

export async function commitIbrForwardingAcl(
	vrUuid: string,
	body: { acl_id: string },
): Promise<IbrForwardingAclRulesResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/acl/commit`,
		body,
	);
	return unwrapData<IbrForwardingAclRulesResult>(res);
}

export async function noCommitIbrForwardingAcl(
	vrUuid: string,
	body: { acl_id: string },
): Promise<IbrForwardingAclRulesResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/acl/no-commit`,
		body,
	);
	return unwrapData<IbrForwardingAclRulesResult>(res);
}

export type IbrForwardingInterfaceListResult = {
	interfaces?: string[];
	error?: string;
};

export async function fetchIbrForwardingInterfaces(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrForwardingInterfaceListResult> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/interfaces`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrForwardingInterfaceListResult>(res);
}

export async function applyIbrForwardingAcl(
	vrUuid: string,
	body: { interface: string; acl_id: string; if_direction?: string },
): Promise<IbrForwardingAclRulesResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/acl/apply`,
		body,
	);
	return unwrapData<IbrForwardingAclRulesResult>(res);
}

export async function unapplyIbrForwardingAcl(
	vrUuid: string,
	body: { interface: string; acl_id: string; if_direction?: string },
): Promise<IbrForwardingAclRulesResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/acl/unapply`,
		body,
	);
	return unwrapData<IbrForwardingAclRulesResult>(res);
}

export type IbrForwardingNatGlobal = {
	enabled: boolean;
	wan_if: string;
	group_id: number;
	use_wan_ip_as_pool: boolean;
	group_exists: boolean;
	available_interfaces?: string[];
};

export type IbrForwardingNatStatusResult = {
	global?: IbrForwardingNatGlobal;
	error?: string;
	ok?: boolean;
	output?: string;
};

export type IbrForwardingNatEntryRow = {
	id: string;
	type: string;
	proto: string;
	inside_ip: string;
	inside_port: number | null;
	outside_ip: string;
	outside_port: number | null;
	vrf_id: string;
	range_start: string;
	range_end: string;
};

export type IbrForwardingNatEntriesResult = {
	entries?: IbrForwardingNatEntryRow[];
	error?: string;
	ok?: boolean;
	output?: string;
};

export type IbrForwardingNatMutationResult = IbrForwardingNatStatusResult & {
	entry?: IbrForwardingNatEntryRow;
	deleted_id?: string;
};

export async function fetchIbrForwardingNatStatus(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrForwardingNatStatusResult> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/nat/status`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrForwardingNatStatusResult>(res);
}

export async function enableIbrForwardingNat(
	vrUuid: string,
	body: { wan_if?: string; use_wan_ip_as_pool?: boolean },
): Promise<IbrForwardingNatMutationResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/nat/enable`,
		body,
	);
	return unwrapData<IbrForwardingNatMutationResult>(res);
}

export async function disableIbrForwardingNat(vrUuid: string): Promise<IbrForwardingNatMutationResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/nat/disable`,
		{},
	);
	return unwrapData<IbrForwardingNatMutationResult>(res);
}

export async function toggleIbrForwardingNatUseWanIp(
	vrUuid: string,
	body: { enabled: boolean },
): Promise<IbrForwardingNatMutationResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/nat/use-wan-ip`,
		body,
	);
	return unwrapData<IbrForwardingNatMutationResult>(res);
}

export async function fetchIbrForwardingNatEntries(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrForwardingNatEntriesResult> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/nat/entries`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrForwardingNatEntriesResult>(res);
}

export async function createIbrForwardingNatEntry(
	vrUuid: string,
	body: Record<string, unknown>,
): Promise<IbrForwardingNatMutationResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/nat/entry`,
		body,
	);
	return unwrapData<IbrForwardingNatMutationResult>(res);
}

export async function deleteIbrForwardingNatEntry(
	vrUuid: string,
	entryId: string,
): Promise<IbrForwardingNatMutationResult> {
	const res = await apiDelete(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/nat/entry/${encodeURIComponent(entryId)}`,
	);
	return unwrapData<IbrForwardingNatMutationResult>(res);
}

export type IbrForwardingIpsecChildSa = {
	name: string;
	status: string;
	in_bytes: number;
	in_packets: number;
	out_bytes: number;
	out_packets: number;
};

export type IbrForwardingIpsecSasConn = {
	name: string;
	status: string;
	local: string;
	remote: string;
	uptime: string;
	children: IbrForwardingIpsecChildSa[];
	source?: string;
	raw_lines?: string[];
};

export type IbrForwardingIpsecSasResult = {
	sas?: IbrForwardingIpsecSasConn[];
	raw?: string;
	error?: string;
	ok?: boolean;
	output?: string;
};

export type IbrForwardingIpsecMutationResult = {
	ok?: boolean;
	error?: string;
	output?: string;
};

export async function fetchIbrForwardingIpsecSas(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrForwardingIpsecSasResult> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/ipsec/sas`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrForwardingIpsecSasResult>(res);
}

export async function connectIbrForwardingIpsec(
	vrUuid: string,
	body: { ipsec_id: string },
): Promise<IbrForwardingIpsecMutationResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/ipsec/connect`,
		body,
	);
	return unwrapData<IbrForwardingIpsecMutationResult>(res);
}

export async function disconnectIbrForwardingIpsec(
	vrUuid: string,
	body: { ipsec_id: string },
): Promise<IbrForwardingIpsecMutationResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/ipsec/disconnect`,
		body,
	);
	return unwrapData<IbrForwardingIpsecMutationResult>(res);
}

export type IbrForwardingIpsecTunnelRow = {
	ID: string;
	ike_local_ip?: string;
	ike_remote_ip?: string;
	ike_dpd_delay?: number;
	ike_dpd_timeout?: number;
	ike_mode?: string;
	ike_proposal_local?: string;
	ike_proposal_remote?: { remote_id?: string; pre_shared_key?: string };
	traffic_selectors_local?: string;
	traffic_selectors_remote?: string;
	vrf_id?: string;
	sa_dpd_action?: string;
	sa_esp_proposals?: string;
	'sa-initiate'?: string | boolean;
	source?: 'local' | 'cloud' | 'both';
};

export type IbrForwardingIpsecTunnelsResult = {
	tunnels?: IbrForwardingIpsecTunnelRow[];
	raw?: string;
	error?: string;
};

export type IbrForwardingIpsecAutoreconnectConfig = {
	enabled: boolean;
	reconnect_enabled: boolean;
	interval: number;
	max_retries: number;
};

export type IbrForwardingIpsecReconnectLogRow = {
	time: string;
	tunnel_id: string;
	action: string;
	detail: string;
};

export type IbrForwardingIpsecReconnectLogsResult = {
	logs?: IbrForwardingIpsecReconnectLogRow[];
};

export async function fetchIbrForwardingIpsecTunnels(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrForwardingIpsecTunnelsResult> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/ipsec/tunnels`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrForwardingIpsecTunnelsResult>(res);
}

export async function applyIbrForwardingIpsecTunnel(
	vrUuid: string,
	body: IbrForwardingIpsecTunnelRow,
): Promise<IbrForwardingIpsecMutationResult> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/ipsec/tunnels`,
		body,
	);
	return unwrapData<IbrForwardingIpsecMutationResult>(res);
}

export async function deleteIbrForwardingIpsecTunnel(
	vrUuid: string,
	tunnelId: string,
): Promise<IbrForwardingIpsecMutationResult> {
	const res = await apiDelete(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/ipsec/tunnels/${encodeURIComponent(tunnelId)}`,
	);
	return unwrapData<IbrForwardingIpsecMutationResult>(res);
}

export async function fetchIbrForwardingIpsecAutoreconnect(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrForwardingIpsecAutoreconnectConfig> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/ipsec/autoreconnect`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrForwardingIpsecAutoreconnectConfig>(res);
}

export async function saveIbrForwardingIpsecAutoreconnect(
	vrUuid: string,
	body: Partial<IbrForwardingIpsecAutoreconnectConfig>,
): Promise<IbrForwardingIpsecAutoreconnectConfig & { ok?: boolean }> {
	const res = await apiPost(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/ipsec/autoreconnect`,
		body,
	);
	return unwrapData<IbrForwardingIpsecAutoreconnectConfig & { ok?: boolean }>(res);
}

export async function fetchIbrForwardingIpsecReconnectLogs(
	vrUuid: string,
	options?: { skipCache?: boolean },
): Promise<IbrForwardingIpsecReconnectLogsResult> {
	const res = await apiRequest(
		`/api/vr-instances/${encodeURIComponent(vrUuid)}/device/forwarding/ipsec/reconnect-logs`,
		{ skipCache: options?.skipCache ?? true },
	);
	return unwrapData<IbrForwardingIpsecReconnectLogsResult>(res);
}
