/**
 * 手工回归：npx tsx src/services/network/mgmtNicResolver.selftest.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Paths, PciNic } from '../../vrwizard.js';
import {
	extractTargetHostFromEndpoint,
	findOsIpv4ForPci,
	isLoopbackIp,
	isOsResidentPci,
	isValidIpv4,
	normalizeIpAddress,
	parseDefaultRouteDev,
	parseIpRouteGetOutput,
	persistMgmtContextChanges,
	resolveLocalAddressToOsPcis,
	resolveMgmtProtectionContext,
	resolveNetdevToPhysicalOsPcis,
	type MgmtNicProbeDeps,
} from './mgmtNicResolver.js';

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

// 1. 纯字符串与地址工具
assert(normalizeIpAddress('::ffff:10.23.5.101') === '10.23.5.101', '应还原 ::ffff: IPv4 映射地址');
assert(normalizeIpAddress('10.23.5.101/24') === '10.23.5.101', '应剥离 /CIDR');
assert(normalizeIpAddress('[fd00::1]%eth0') === 'fd00::1', '应剥离方括号与 zone');
assert(isValidIpv4('10.23.5.101') === true, '合法 IPv4');
assert(isValidIpv4('10.23.5.999') === false, '非法 IPv4 octet');
assert(isValidIpv4('::1') === false, 'IPv6 不是 IPv4');
assert(isLoopbackIp('::ffff:127.0.0.1') === true, '127.0.0.1 应判回环');
assert(isLoopbackIp('::1') === true, '::1 应判回环');
assert(isLoopbackIp('10.23.5.101') === false, '业务/管理 IP 非回环');

assert(extractTargetHostFromEndpoint('https://10.202.8.25:5001/api') === '10.202.8.25', '提取 URL host');
assert(extractTargetHostFromEndpoint('sdnc.internal:8016') === 'sdnc.internal', '提取 host:port 域名');
assert(extractTargetHostFromEndpoint('[fd00::10]:8016') === 'fd00::10', '提取 [ipv6]:port');

const parsedRoute = parseIpRouteGetOutput('10.202.8.25 via 10.23.5.1 dev ens9 src 10.23.5.109 uid 0 \n    cache ');
assert(parsedRoute?.dev === 'ens9' && parsedRoute?.src === '10.23.5.109', '应解析 ip route get dev/src');
assert(parseIpRouteGetOutput('10.23.5.10 dev ens3.100@ens3 src 10.23.5.101')?.dev === 'ens3.100', '应剥离 @peer');
assert(parseIpRouteGetOutput('local 127.0.0.1 dev lo src 127.0.0.1') === null, '忽略 local lo 路由');
assert(parseIpRouteGetOutput('RTNETLINK answers: Network is unreachable') === null, '忽略 unreachable 错误');
assert(parseDefaultRouteDev('default via 10.23.5.1 dev br0 proto static src 10.23.5.101')?.dev === 'br0', '应解析 default dev');

// 2. sysfs bridge / bond / VLAN 向下递归追溯与环路/vfio 过滤
const pciNics: PciNic[] = [
	{ pci: '0000:00:02.0', ifnames: [], macs: [], driver: 'vfio-pci' },
	{ pci: '0000:00:03.0', ifnames: ['ens3'], macs: ['52:54:00:00:00:03'], driver: 'virtio-pci' },
	{ pci: '0000:00:09.0', ifnames: ['ens9'], macs: ['52:54:00:00:00:09'], driver: 'virtio-pci' },
	{ pci: '0000:00:0a.0', ifnames: ['ens10'], macs: ['52:54:00:00:00:0a'], driver: 'virtio-pci' },
];

const mockDirs: Record<string, string[]> = {
	'/sys/class/net/ens3.100': ['lower_ens3'],
	'/sys/class/net/bond0': ['lower_ens9', 'lower_ens10'],
	'/sys/class/net/br0': ['brif'],
	'/sys/class/net/br0/brif': ['bond0', 'tap0'],
	'/sys/class/net/loopA': ['lower_loopB'],
	'/sys/class/net/loopB': ['lower_loopA'],
	'/sys/class/net/ens3': ['device'],
};
const mockLinks: Record<string, string> = {
	'/sys/class/net/ens3.100/lower_ens3': '/sys/class/net/ens3',
	'/sys/class/net/bond0/lower_ens9': '/sys/class/net/ens9',
	'/sys/class/net/bond0/lower_ens10': '/sys/class/net/ens10',
	'/sys/class/net/loopA/lower_loopB': '/sys/class/net/loopB',
	'/sys/class/net/loopB/lower_loopA': '/sys/class/net/loopA',
	'/sys/class/net/ens3/device': '/sys/devices/pci0000:00/0000:00:03.0',
};
const sysfsDeps: MgmtNicProbeDeps = {
	platform: 'linux',
	sysClassNetRoot: '/sys/class/net',
	existsSync: (p) => p in mockDirs || p in mockLinks,
	readdirSync: (p) => mockDirs[p] ?? [],
	realpathSync: (p) => mockLinks[p] ?? p,
	readPciDriver: (pci) => (pci === '0000:00:02.0' ? 'vfio-pci' : 'virtio-pci'),
};

assert(!isOsResidentPci('0000:00:02.0', pciNics, sysfsDeps.readPciDriver), 'vfio-pci 不应视为 os_resident');
assert(isOsResidentPci('0000:00:09.0', pciNics, sysfsDeps.readPciDriver), 'virtio-pci 且有 netdev 应为 os_resident');
assert(
	JSON.stringify(resolveNetdevToPhysicalOsPcis('ens3.100', pciNics, sysfsDeps)) === JSON.stringify(['0000:00:03.0']),
	'VLAN 应向下追溯到 ens3 物理 PCI',
);
assert(
	JSON.stringify(resolveNetdevToPhysicalOsPcis('br0', pciNics, sysfsDeps)) ===
		JSON.stringify(['0000:00:09.0', '0000:00:0a.0']),
	'bridge -> bond -> physical 应收集全部底层物理 PCI 且忽略虚拟 tap0',
);
assert(
	resolveNetdevToPhysicalOsPcis('loopA', pciNics, sysfsDeps).length === 0,
	'sysfs lower_* 环路不得死循环',
);

const osStateWithBridge = {
	br0: { ipv4: '10.23.5.109/24' },
	lo: { ipv4: '127.0.0.1/8' },
};
assert(
	findOsIpv4ForPci('0000:00:09.0', pciNics, osStateWithBridge, sysfsDeps) === '10.23.5.109',
	'地址挂在 br0 时应能反查出底层物理 PCI 的管理 IPv4',
);

// 3. HTTP localAddress 映射（含 ::ffff: 与回环过滤）
const ifaceInfoDeps: MgmtNicProbeDeps = {
	...sysfsDeps,
	networkInterfaces: () => ({
		ens3: [{ address: '192.168.100.10', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '' } as os.NetworkInterfaceInfo],
		br0: [{ address: '10.23.5.109', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '' } as os.NetworkInterfaceInfo],
		lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: '' } as os.NetworkInterfaceInfo],
	}),
};
const localDirect = resolveLocalAddressToOsPcis('::ffff:192.168.100.10', pciNics, ifaceInfoDeps);
assert(localDirect.pcis.length === 1 && localDirect.pcis[0] === '0000:00:03.0', '应将 ::ffff:IP 映射到 NIC-A');
const localLoop = resolveLocalAddressToOsPcis('::ffff:127.0.0.1', pciNics, ifaceInfoDeps);
assert(localLoop.isLoopback && localLoop.pcis.length === 0, '回环地址不得映射为管理口');

const dummyPaths = { base: '.', vrcontrolConf: '.__nonexistent_vrcontrol__.conf' } as Paths;

// 4. 首次浏览器访问标定 mgmt_pci（忽略更小 BDF 的 vfio 与其它 OS 卡）
const stateFirst: Record<string, unknown> = {};
const ctxUnified = await resolveMgmtProtectionContext({
	paths: dummyPaths,
	state: stateFirst,
	pciNics,
	requestLocalAddress: '::ffff:192.168.100.10',
	persistFromSession: true,
	deps: {
		...ifaceInfoDeps,
		sdncConsoleBase: 'http://192.168.100.254:5001',
		sdncCsmctlAddress: null,
		execFileAsync: async (_f, args) => {
			if (args.includes('192.168.100.254')) {
				return { stdout: '192.168.100.254 dev ens3 src 192.168.100.10 uid 0', stderr: '' };
			}
			return { stdout: '', stderr: '' };
		},
	},
});
assert(ctxUnified.mgmtPci === '0000:00:03.0' && stateFirst.mgmt_pci === '0000:00:03.0', '首次访问应写入 NIC-A 到 state.mgmt_pci');
assert(ctxUnified.controlPlanePci === null && stateFirst.control_plane_pci === undefined, '单口合一时 control_plane_pci 应保持为空');
assert(!ctxUnified.isSeparated && ctxUnified.protectedMgmtPcis.length === 1, '单口合一保护集仅含 NIC-A');

// 5. 双管理口分离：访问走 NIC-A (03.0)，去 SDNC 路由走后加卡 NIC-B (09.0 via ens9)
const stateSeparated: Record<string, unknown> = { mgmt_pci: '0000:00:03.0' };
const ctxSep = await resolveMgmtProtectionContext({
	paths: dummyPaths,
	state: stateSeparated,
	pciNics,
	requestLocalAddress: '::ffff:192.168.100.10',
	persistFromSession: true,
	deps: {
		...ifaceInfoDeps,
		sdncConsoleBase: 'http://sdnc.example.com:5001',
		sdncCsmctlAddress: 'sdnc.example.com:8016',
		dnsLookup: async () => ({ address: '10.202.8.25', family: 4 }),
		execFileAsync: async (_f, args) => {
			if (args.includes('10.202.8.25')) {
				return { stdout: '10.202.8.25 via 10.23.5.1 dev ens9 src 10.23.5.109 uid 0', stderr: '' };
			}
			return { stdout: '', stderr: '' };
		},
	},
});
assert(ctxSep.isSeparated === true, 'NIC-A != NIC-B 应识别为双管理口分离');
assert(ctxSep.mgmtPci === '0000:00:03.0' && ctxSep.controlPlanePci === '0000:00:09.0', '应记录分离控制面出口 09.0');
assert(stateSeparated.control_plane_pci === '0000:00:09.0', 'control_plane_pci 应刷新进 state');
assert(
	ctxSep.protectedMgmtPcis.includes('0000:00:03.0') && ctxSep.protectedMgmtPcis.includes('0000:00:09.0'),
	'分离态保护集必须同时覆盖 NIC-A 与 NIC-B',
);

// 6. 已有 state.mgmt_pci 不被另一访客会话漂移覆盖，但当次会话所在卡仍进保护集防自杀
const stateLocked = { ...stateSeparated };
const ctxAltSession = await resolveMgmtProtectionContext({
	paths: dummyPaths,
	state: stateLocked,
	pciNics,
	requestLocalAddress: '::ffff:10.23.5.109',
	persistFromSession: true,
	deps: {
		...ifaceInfoDeps,
		sdncConsoleBase: 'http://192.168.100.254:5001',
		sdncCsmctlAddress: null,
		execFileAsync: async (_f, args) => {
			if (args.includes('192.168.100.254')) {
				return { stdout: '192.168.100.254 dev ens3 src 192.168.100.10 uid 0', stderr: '' };
			}
			return { stdout: '', stderr: '' };
		},
	},
});
assert(stateLocked.mgmt_pci === '0000:00:03.0', '已有 state.mgmt_pci 不得因其它会话访问而漂移改写');
assert(stateLocked.control_plane_pci === null, '控制面路由收敛回 NIC-A 时应自动清空旧 control_plane_pci 释放旧卡');
assert(ctxAltSession.protectedMgmtPcis.includes('0000:00:09.0'), '当前请求会话所在口（br0->09.0/0a.0）仍须防误伤');

// 7. 控制面探测短暂失败时保留缓存 control_plane_pci；目标清空时自动清理
const stateProbeFail: Record<string, unknown> = { mgmt_pci: '0000:00:03.0', control_plane_pci: '0000:00:09.0' };
const ctxProbeFail = await resolveMgmtProtectionContext({
	paths: dummyPaths,
	state: stateProbeFail,
	pciNics,
	persistFromSession: false,
	deps: {
		...ifaceInfoDeps,
		sdncConsoleBase: 'http://sdnc.example.com:5001',
		sdncCsmctlAddress: null,
		dnsLookup: async () => await new Promise((resolve) => setTimeout(() => resolve({ address: '1.2.3.4', family: 4 }), 300)),
		timeoutMs: 30,
	},
});
assert(ctxProbeFail.protectedMgmtPcis.includes('0000:00:09.0'), '探测超时应临时保留上次缓存 control_plane_pci');
assert(stateProbeFail.control_plane_pci === '0000:00:09.0', '探测失败不应清掉缓存 control_plane_pci');

const stateClearedTarget: Record<string, unknown> = { mgmt_pci: '0000:00:03.0', control_plane_pci: '0000:00:09.0' };
const ctxClearedTarget = await resolveMgmtProtectionContext({
	paths: dummyPaths,
	state: stateClearedTarget,
	pciNics,
	persistFromSession: false,
	deps: {
		...ifaceInfoDeps,
		sdncConsoleBase: null,
		sdncCsmctlAddress: null,
	},
});
assert(stateClearedTarget.control_plane_pci === null && ctxClearedTarget.controlPlanePci === null, '目标清空后应释放旧 control_plane_pci');

// 8. 无 HTTP 会话时不得锁死 state.mgmt_pci，仅运行时兜底（禁止选 vfio 02.0）+ warn
const stateEmptyNoSession: Record<string, unknown> = {};
const warnings: string[] = [];
const ctxNoSession = await resolveMgmtProtectionContext({
	paths: dummyPaths,
	state: stateEmptyNoSession,
	pciNics,
	requestLocalAddress: '127.0.0.1',
	persistFromSession: true,
	deps: {
		...ifaceInfoDeps,
		sdncConsoleBase: null,
		sdncCsmctlAddress: null,
		execFileAsync: async (_f, args) => {
			if (args.includes('default')) {
				return { stdout: 'default via 192.168.100.1 dev ens3 src 192.168.100.10', stderr: '' };
			}
			return { stdout: '', stderr: '' };
		},
		warn: (m) => warnings.push(m),
	},
});
assert(stateEmptyNoSession.mgmt_pci === undefined, '回环/无会话不得把兜底口写死进 state.mgmt_pci');
assert(ctxNoSession.usedRuntimeFallback === true && ctxNoSession.protectedMgmtPcis.includes('0000:00:03.0'), '运行时默认路由兜底应保护 ens3 (03.0)');
assert(!ctxNoSession.protectedMgmtPcis.includes('0000:00:02.0'), '运行时兜底严禁选中 vfio-pci');
assert(warnings.length === 1, '运行时兜底应打 warning 日志');

// 9. P0 回归：PCIe 多级桥路径含 root port 与末端设备多个 BDF 时，必须匹配最后一个末端 BDF
const pciBridgeNics: PciNic[] = [
	{ pci: '0000:00:1c.0', ifnames: [], macs: [], driver: 'pcieport' },
	{ pci: '0000:02:00.0', ifnames: ['ens3f0'], macs: [], driver: 'virtio-pci' },
];
const pciBridgeRes = resolveNetdevToPhysicalOsPcis('ens3f0.200', pciBridgeNics, {
	platform: 'linux',
	sysClassNetRoot: '/sys/class/net',
	existsSync: (p) =>
		p === '/sys/class/net/ens3f0.200' || p === '/sys/class/net/ens3f0/device',
	readdirSync: (p) => (p === '/sys/class/net/ens3f0.200' ? ['lower_ens3f0'] : []),
	realpathSync: (p) =>
		p === '/sys/class/net/ens3f0/device'
			? '/sys/devices/pci0000:00/0000:00:1c.0/0000:02:00.0/virtio1'
			: p === '/sys/class/net/ens3f0.200/lower_ens3f0'
				? '/sys/class/net/ens3f0'
				: p,
	readPciDriver: (pci) => (pci === '0000:02:00.0' ? 'virtio-pci' : 'pcieport'),
});
assert(
	pciBridgeRes.length === 1 && pciBridgeRes[0] === '0000:02:00.0',
	`PCIe 多级桥必须取最后一个末端 BDF 02:00.0，实际=${JSON.stringify(pciBridgeRes)}`,
);

// 10. P0 回归：双物理从口合一 bond0 访问兼走 SDNC，不得把第二个从口误判为 control_plane_pci
const bondState: Record<string, unknown> = {};
const ctxBondUnified = await resolveMgmtProtectionContext({
	paths: dummyPaths,
	state: bondState,
	pciNics,
	requestLocalAddress: '::ffff:10.23.5.109',
	persistFromSession: true,
	deps: {
		...ifaceInfoDeps,
		sdncConsoleBase: 'http://10.202.8.25:5001',
		sdncCsmctlAddress: null,
		execFileAsync: async (_f, args) => {
			if (args.includes('10.202.8.25')) {
				return { stdout: '10.202.8.25 via 10.23.5.1 dev br0 src 10.23.5.109 uid 0', stderr: '' };
			}
			return { stdout: '', stderr: '' };
		},
	},
});
assert(ctxBondUnified.isSeparated === false, '同一 bond/bridge 访问兼连控制器不得误判为双口分离');
assert(ctxBondUnified.controlPlanePci === null, '双从口全归属访问口时 control_plane_pci 应为 null');
assert(
	Array.isArray(bondState.mgmt_pcis) &&
		bondState.mgmt_pcis.includes('0000:00:09.0') &&
		bondState.mgmt_pcis.includes('0000:00:0a.0'),
	'多从口首次标定应持久 mgmt_pcis',
);
const ctxBondNonHttp = await resolveMgmtProtectionContext({
	paths: dummyPaths,
	state: bondState,
	pciNics,
	persistFromSession: false,
	deps: { ...ifaceInfoDeps, sdncConsoleBase: null, sdncCsmctlAddress: null },
});
assert(
	ctxBondNonHttp.protectedMgmtPcis.includes('0000:00:09.0') &&
		ctxBondNonHttp.protectedMgmtPcis.includes('0000:00:0a.0'),
	'非 HTTP/出厂调用仍须持续保护 mgmt_pcis 中的全部从口',
);

// 11. P1 回归：persistMgmtContextChanges 仅合并回写，不得覆盖并发 factory_reset / os_nic_attach_pci 修改
const raceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'paas-mgmt-race-'));
try {
	const raceStateFile = path.join(raceRoot, 'state.json');
	fs.writeFileSync(raceStateFile, '{}', 'utf8');
	const racePaths = { base: raceRoot, stateFile: raceStateFile, vrcontrolConf: path.join(raceRoot, 'v.conf') } as Paths;
	const raceMem: Record<string, unknown> = {};
	const ctxRace = await resolveMgmtProtectionContext({
		paths: racePaths,
		state: raceMem,
		pciNics,
		requestLocalAddress: '::ffff:192.168.100.10',
		persistFromSession: true,
		deps: { ...ifaceInfoDeps, sdncConsoleBase: null, sdncCsmctlAddress: null },
	});
	// 模拟并发写入了 os_nic_attach_pci
	fs.writeFileSync(raceStateFile, JSON.stringify({ os_nic_attach_pci: ['0000:00:07.0', '0000:00:08.0'] }), 'utf8');
	const wrote = persistMgmtContextChanges(racePaths, ctxRace);
	assert(wrote === true, '应合并回写首次 mgmt_pci');
	const afterRace = JSON.parse(fs.readFileSync(raceStateFile, 'utf8'));
	assert(afterRace.mgmt_pci === '0000:00:03.0', '应写入 mgmt_pci');
	assert(
		Array.isArray(afterRace.os_nic_attach_pci) &&
			afterRace.os_nic_attach_pci.includes('0000:00:07.0') &&
			afterRace.os_nic_attach_pci.includes('0000:00:08.0'),
		'不得覆盖并发写入的 os_nic_attach_pci',
	);
} finally {
	fs.rmSync(raceRoot, { recursive: true, force: true });
}

// 12. 回归：出厂后未初始化态（persistFromSession=false）仅会话预览不写盘锁死；切新管理 IP 后单口合一且初始化 apply 时才锁定
const deferredResetState: Record<string, unknown> = { mgmt_pci: null, control_plane_pci: null };
const singleNicBDeps: MgmtNicProbeDeps = {
	...sysfsDeps,
	networkInterfaces: () => ({
		ens3: [{ address: '10.21.225.103', netmask: '255.255.0.0', family: 'IPv4', mac: '', internal: false, cidr: '' } as os.NetworkInterfaceInfo],
		ens9: [{ address: '10.23.5.103', netmask: '255.255.0.0', family: 'IPv4', mac: '', internal: false, cidr: '' } as os.NetworkInterfaceInfo],
		lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: '' } as os.NetworkInterfaceInfo],
	}),
	sdncConsoleBase: 'http://10.23.5.93:5001',
	sdncCsmctlAddress: null,
	execFileAsync: async (_f, args) => {
		if (args.includes('10.23.5.93')) {
			return { stdout: '10.23.5.93 dev ens9 src 10.23.5.103 uid 0', stderr: '' };
		}
		return { stdout: '', stderr: '' };
	},
};

// 12a) 刚出厂时旧页 10.21.225.103 (ens3=03.0) 自动跳转 /init 并拉取 /status（persistFromSession=false）：只预览不回锁
const ctxPreviewOldIp = await resolveMgmtProtectionContext({
	paths: dummyPaths,
	state: deferredResetState,
	pciNics,
	requestLocalAddress: '::ffff:10.21.225.103',
	persistFromSession: false,
	deps: singleNicBDeps,
});
assert(deferredResetState.mgmt_pci === null && deferredResetState.control_plane_pci === null, '未初始化 GET /status 不得回锁 state.mgmt_pci 或写 control_plane_pci');
assert(ctxPreviewOldIp.stateChanged === false && ctxPreviewOldIp.mgmtPci === null && ctxPreviewOldIp.mgmtPciLocked === false, '未初始化预览应保持未锁定态');
assert(ctxPreviewOldIp.sessionMgmtPci === '0000:00:03.0' && ctxPreviewOldIp.controlPlanePci === '0000:00:09.0', '旧 IP 预览应识别分离态 03.0 + 09.0');
assert(ctxPreviewOldIp.isSeparated === true, '旧 IP 预览 isSeparated 应为 true');
assert(
	ctxPreviewOldIp.protectedMgmtPcis.includes('0000:00:03.0') && ctxPreviewOldIp.protectedMgmtPcis.includes('0000:00:09.0'),
	'旧 IP 预览保护集应含 03.0 与 09.0',
);

// 12b) 运维改用新管理 IP 10.23.5.103 (ens9=09.0) 打开页面（persistFromSession=false）：立刻切换为单口合一且释放 03.0
const ctxPreviewNewIp = await resolveMgmtProtectionContext({
	paths: dummyPaths,
	state: deferredResetState,
	pciNics,
	requestLocalAddress: '::ffff:10.23.5.103',
	persistFromSession: false,
	deps: singleNicBDeps,
});
assert(deferredResetState.mgmt_pci === null && ctxPreviewNewIp.stateChanged === false, '切新 IP 打开预览仍保持未锁盘');
assert(ctxPreviewNewIp.sessionMgmtPci === '0000:00:09.0' && ctxPreviewNewIp.controlPlanePci === null, '切新 IP 后应收敛为单口合一 09.0');
assert(ctxPreviewNewIp.isSeparated === false, '切新 IP 后 isSeparated 应为 false');
assert(!ctxPreviewNewIp.protectedMgmtPcis.includes('0000:00:03.0'), '切新 IP 后旧访问口 03.0 应退出保护集以供选为业务口');

// 12c) 回环/无会话在未初始化态也不锁盘且 sessionMgmtPci=null
const ctxLoopUnlocked = await resolveMgmtProtectionContext({
	paths: dummyPaths,
	state: deferredResetState,
	pciNics,
	requestLocalAddress: '127.0.0.1',
	persistFromSession: false,
	deps: {
		...singleNicBDeps,
		execFileAsync: async (_f, args) => {
			if (args.includes('default')) return { stdout: 'default via 10.21.225.1 dev ens3 src 10.21.225.103', stderr: '' };
			if (args.includes('10.23.5.93')) return { stdout: '10.23.5.93 dev ens9 src 10.23.5.103 uid 0', stderr: '' };
			return { stdout: '', stderr: '' };
		},
		warn: () => {},
	},
});
assert(
	ctxLoopUnlocked.sessionMgmtPci === null &&
		ctxLoopUnlocked.mgmtPciLocked === false &&
		ctxLoopUnlocked.usedRuntimeFallback === true &&
		ctxLoopUnlocked.stateChanged === false,
	'回环未初始化态 sessionMgmtPci 必须为 null 且不写盘',
);

// 12d) 用户点击执行初始化 apply_restart（persistFromSession=true）：正式锁定新管理口 09.0
const ctxCommitNewIp = await resolveMgmtProtectionContext({
	paths: dummyPaths,
	state: deferredResetState,
	pciNics,
	requestLocalAddress: '::ffff:10.23.5.103',
	persistFromSession: true,
	deps: singleNicBDeps,
});
assert(deferredResetState.mgmt_pci === '0000:00:09.0', '执行初始化应用后应正式锁定 state.mgmt_pci=09.0');
assert(ctxCommitNewIp.mgmtPci === '0000:00:09.0' && ctxCommitNewIp.mgmtPciLocked === true && ctxCommitNewIp.stateChanged === true, '正式锁定后 mgmtPciLocked 应为 true');

console.log('mgmtNicResolver.selftest: ok');
