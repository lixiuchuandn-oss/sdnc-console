/**
 * 手工回归：npx tsx src/services/network/mgmtRoutes.selftest.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OsNic, Paths, PciNic } from '../../vrwizard.js';
import { resolveMgmtProtectionContext } from './mgmtNicResolver.js';
import {
	MgmtRouteError,
	createMgmtRoute,
	deleteMgmtRoute,
	findReservedCidrOverlap,
	getMgmtRoutesOverview,
	ipv4ToUint32,
	listWhitelistedMgmtInterfaces,
	parseIpAddrShowOutput,
	parseIpRouteShowOutput,
	parseIpv4CidrStrict,
	reconcileMgmtRoutes,
	uint32ToIpv4,
	updateMgmtRoute,
	type MgmtRoutesDeps,
} from './mgmtRoutes.js';

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

async function assertRejectsCode(
	fn: () => Promise<unknown>,
	expectedStatus: number,
	substr: string,
	label: string,
): Promise<void> {
	try {
		await fn();
		throw new Error(`${label}：预期应拒绝，但实际成功`);
	} catch (e) {
		if (!(e instanceof MgmtRouteError)) {
			throw new Error(`${label}：预期抛出 MgmtRouteError，实际为 ${e instanceof Error ? e.message : String(e)}`);
		}
		if (e.status !== expectedStatus) {
			throw new Error(`${label}：预期 HTTP ${expectedStatus}，实际 ${e.status}（${e.message}）`);
		}
		if (substr && !e.message.includes(substr)) {
			throw new Error(`${label}：错误消息 "${e.message}" 未包含 "${substr}"`);
		}
	}
}

// 1. 严格 CIDR 校验、无符号 32 位运算（高位 >= 128 不溢出）、主机位纠正建议与保留网段拦截
{
	const hi = ipv4ToUint32('200.168.10.25');
	assert(hi !== null && hi > 0 && uint32ToIpv4(hi) === '200.168.10.25', '无符号 32 位转换不得溢出为负数');

	const okCidr = parseIpv4CidrStrict('10.202.8.0/25');
	assert(okCidr.ok && okCidr.cidr === '10.202.8.0/25', '合法网络号应通过');

	const hostBit = parseIpv4CidrStrict('10.202.8.25/25');
	assert(!hostBit.ok && hostBit.suggestedCidr === '10.202.8.0/25', '含主机位应给出建议网络号 10.202.8.0/25');

	const defRoute = parseIpv4CidrStrict('0.0.0.0/0');
	assert(!defRoute.ok && defRoute.error.includes('0.0.0.0/0'), '禁止 0.0.0.0/0 默认路由');

	const hiNet = parseIpv4CidrStrict('192.168.80.0/24');
	assert(hiNet.ok && findReservedCidrOverlap(hiNet.networkInt, hiNet.prefix) === null, '普通私网不应误判保留网段');

	const loopNet = parseIpv4CidrStrict('127.1.0.0/16');
	assert(loopNet.ok && findReservedCidrOverlap(loopNet.networkInt, loopNet.prefix) !== null, '应拦截回环网段重叠');

	const mcastNet = parseIpv4CidrStrict('224.0.0.0/8');
	assert(mcastNet.ok && findReservedCidrOverlap(mcastNet.networkInt, mcastNet.prefix) !== null, '应拦截组播网段');

	const llNet = parseIpv4CidrStrict('169.254.0.0/16');
	assert(llNet.ok && findReservedCidrOverlap(llNet.networkInt, llNet.prefix) !== null, '应拦截链路本地网段');
}

// 2. 内核 ip -4 route show & ip -4 -o addr show 解析（含 /32 裸主机路由、@peer 剥离与 flags）
{
	const routeOut = [
		'default via 10.205.16.1 dev eth0 proto static metric 100',
		'10.202.8.25 via 10.205.16.1 dev eth0 proto static onlink',
		'10.202.8.0/25 via 10.205.16.1 dev eth0 proto static metric 50 onlink linkdown',
		'10.205.16.0/24 dev eth0 proto kernel scope link src 10.205.16.232 metric 100',
		'10.16.163.152/29 dev eth1 proto kernel scope link src 10.16.163.158',
		'blackhole 10.99.0.0/24',
		'10.10.10.0/24 dev eth0.100@eth0 proto kernel scope link src 10.10.10.2',
	].join('\n');

	const parsed = parseIpRouteShowOutput(routeOut);
	assert(parsed.length === 6, `应过滤 blackhole 并解析 6 条有效路由，实际 ${parsed.length}`);
	assert(parsed[0]!.dst === '0.0.0.0/0' && parsed[0]!.metric === 100, '应规范 default -> 0.0.0.0/0');
	assert(parsed[1]!.dst === '10.202.8.25/32' && parsed[1]!.onlink === true, '裸主机路由应补全 /32 并保留 onlink');
	assert(parsed[2]!.linkdown === true && parsed[2]!.metric === 50, '应保留 linkdown 与 metric');
	assert(parsed[5]!.dev === 'eth0.100', '应剥离 @peer');

	const addrOut = [
		'1: lo    inet 127.0.0.1/8 scope host lo',
		'2: eth0    inet 10.205.16.232/24 brd 10.205.16.255 scope global dynamic eth0',
		'2: eth0    inet 172.16.88.2/30 scope global eth0',
		'3: eth1@if10    inet 10.16.163.158/29 scope global eth1',
	].join('\n');
	const addrMap = parseIpAddrShowOutput(addrOut);
	assert((addrMap.get('eth0')?.length ?? 0) === 2, '应收集同接口多个 IPv4 子网');
	assert(addrMap.get('eth1')?.[0] === '10.16.163.158/29', '应剥离 addr 中的 @if');
}

// 构造双管理口私有云仿真拓扑：
// - eth1 (0000:00:0b.0): 10.16.163.158/29 (PaaS 访问口)
// - eth0 (0000:00:0a.0): 10.205.16.232/24 + 172.16.88.2/30 (控制器互通口)
// - ens7 (0000:00:07.0): 业务口池 (vfio-pci)
// - ens8 (0000:00:08.0): 业务口池 (vfio-pci)
// - vsw1 / pimreg / docker0 / lo: 非管理口黑名单
const simOsNics: OsNic[] = [
	{ name: 'eth0', ifindex: 2, mac: 'fa:16:3e:cf:fe:6f', operstate: 'up', is_physical: true, pci: '0000:00:0a.0' },
	{ name: 'eth1', ifindex: 3, mac: 'fa:16:3e:cf:fe:70', operstate: 'up', is_physical: true, pci: '0000:00:0b.0' },
	{ name: 'vsw1', ifindex: 4, mac: '02:fe:0d:c9:21:2a', operstate: 'up', is_physical: false, pci: '' },
	{ name: 'pimreg', ifindex: 5, mac: '00:00:00:00:00:00', operstate: 'unknown', is_physical: false, pci: '' },
	{ name: 'docker0', ifindex: 6, mac: '02:42:ac:11:00:01', operstate: 'down', is_physical: false, pci: '' },
];

const simPciNics: PciNic[] = [
	{ pci: '0000:00:07.0', ifnames: [], macs: ['52:54:00:00:00:07'], driver: 'vfio-pci' },
	{ pci: '0000:00:08.0', ifnames: [], macs: ['52:54:00:00:00:08'], driver: 'vfio-pci' },
	{ pci: '0000:00:0a.0', ifnames: ['eth0'], macs: ['fa:16:3e:cf:fe:6f'], driver: 'virtio-pci' },
	{ pci: '0000:00:0b.0', ifnames: ['eth1'], macs: ['fa:16:3e:cf:fe:70'], driver: 'virtio-pci' },
];

// 3. 白名单过滤验证
{
	const ipv4s = new Map([
		['eth0', ['10.205.16.232/24']],
		['eth1', ['10.16.163.158/29']],
		['vsw1', ['10.16.163.188/29']],
		['docker0', ['172.17.0.1/16']],
	]);
	const list = listWhitelistedMgmtInterfaces({
		osNics: simOsNics,
		pciNics: simPciNics,
		state: { os_nic_attach_pci: ['0000:00:07.0', '0000:00:08.0'] },
		ipv4sByDev: ipv4s,
		managedRoutes: [],
		sessionAccessDevs: ['eth1'],
		controlPlaneDevs: ['eth0'],
		probeDeps: { platform: 'linux', readPciDriver: (p) => (p.endsWith('07.0') || p.endsWith('08.0') ? 'vfio-pci' : 'virtio-pci') },
	});
	assert(list.length === 2, `白名单应仅含 eth0 与 eth1，实际 ${list.map((x) => x.name).join(',')}`);
	assert(list.find((x) => x.name === 'eth1')?.role_tags.includes('access'), 'eth1 应标 access');
	assert(list.find((x) => x.name === 'eth0')?.role_tags.includes('control_plane'), 'eth0 应标 control_plane');
}

// 用可变内核表和命令跟踪器构建端到端测试环境
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'paas-mgmt-routes-'));
try {
	const paths: Paths = {
		base: tmpRoot,
		stateFile: path.join(tmpRoot, 'state.json'),
		nicRolesConf: path.join(tmpRoot, 'nic_roles.conf'),
		registerVrConf: path.join(tmpRoot, 'registervr.conf'),
		vrcontrolConf: path.join(tmpRoot, 'vrcontrol.conf'),
		mgmtRoutesConf: path.join(tmpRoot, 'mgmt_routes.json'),
		vbrasCliSock: path.join(tmpRoot, 'cli.sock'),
		vbrasCliStartupConf: path.join(tmpRoot, 'startup-config'),
	};
	fs.writeFileSync(
		paths.stateFile,
		JSON.stringify({ mgmt_pci: '0000:00:0b.0', os_nic_attach_pci: ['0000:00:07.0', '0000:00:08.0'] }),
		'utf8',
	);
	fs.writeFileSync(
		paths.vrcontrolConf,
		JSON.stringify({ sdnc_console_base: 'http://10.202.8.25:5001', sdnc_csmctl_address: '10.202.8.25:8016' }),
		'utf8',
	);

	interface SimRoute {
		dst: string;
		gateway: string;
		dev: string;
		proto: string;
		scope: string;
		metric: number | null;
		src: string;
		onlink: boolean;
		linkdown: boolean;
	}

	let simKernelRoutes: SimRoute[] = [
		{ dst: '10.205.16.0/24', gateway: '', dev: 'eth0', proto: 'kernel', scope: 'link', metric: 100, src: '10.205.16.232', onlink: false, linkdown: false },
		{ dst: '10.16.163.152/29', gateway: '', dev: 'eth1', proto: 'kernel', scope: 'link', metric: 100, src: '10.16.163.158', onlink: false, linkdown: false },
		// 预先存在一条手工静态路由，用于测试 adopt 纳管
		{ dst: '10.203.0.0/24', gateway: '10.205.16.1', dev: 'eth0', proto: 'static', scope: 'global', metric: null, src: '', onlink: false, linkdown: false },
		// 跳板网段通过 eth1 接入，测试 DELETE 防断连
		{ dst: '10.250.0.0/24', gateway: '10.16.163.153', dev: 'eth1', proto: 'static', scope: 'global', metric: null, src: '', onlink: false, linkdown: false },
	];

	const simAddrLines = [
		'2: eth0    inet 10.205.16.232/24 scope global dynamic eth0',
		'2: eth0    inet 172.16.88.2/30 scope global eth0',
		'3: eth1    inet 10.16.163.158/29 scope global eth1',
	];

	let failNextIpReplace = false;
	const ipInvocations: string[][] = [];

	const renderRoutes = () =>
		simKernelRoutes
			.map((r) => {
				const parts = [r.dst === '0.0.0.0/0' ? 'default' : r.dst.replace(/\/32$/, '')];
				if (r.gateway) parts.push('via', r.gateway);
				parts.push('dev', r.dev);
				if (r.proto) parts.push('proto', r.proto);
				if (r.scope) parts.push('scope', r.scope);
				if (r.src) parts.push('src', r.src);
				if (r.metric !== null) parts.push('metric', String(r.metric));
				if (r.onlink) parts.push('onlink');
				if (r.linkdown) parts.push('linkdown');
				return parts.join(' ');
			})
			.join('\n');

	const parseCmdRoute = (args: string[]) => {
		const dst = args[3]!;
		const gwIdx = args.indexOf('via');
		const devIdx = args.indexOf('dev');
		const metricIdx = args.indexOf('metric');
		return {
			dst,
			gateway: gwIdx >= 0 ? args[gwIdx + 1]! : '',
			dev: devIdx >= 0 ? args[devIdx + 1]! : '',
			metric: metricIdx >= 0 ? Number(args[metricIdx + 1]) : null,
			onlink: args.includes('onlink'),
		};
	};

	const simDeps: MgmtRoutesDeps = {
		platform: 'linux',
		listOsNics: () => simOsNics,
		listPciNicsDetailed: () => simPciNics,
		networkInterfaces: () => ({
			eth0: [{ address: '10.205.16.232', netmask: '255.255.255.0', family: 'IPv4', mac: 'fa:16:3e:cf:fe:6f', internal: false, cidr: '10.205.16.232/24' }],
			eth1: [{ address: '10.16.163.158', netmask: '255.255.248.0', family: 'IPv4', mac: 'fa:16:3e:cf:fe:70', internal: false, cidr: '10.16.163.158/29' }],
		}),
		probeDeps: {
			platform: 'linux',
			readPciDriver: (p) => (p.endsWith('07.0') || p.endsWith('08.0') ? 'vfio-pci' : 'virtio-pci'),
			sysClassNetRoot: '/nonexistent-mock-sys',
			existsSync: () => false,
		},
		execFileAsync: async (file, args) => {
			assert(file === 'ip', `仅预期调用 ip，实际 ${file}`);
			ipInvocations.push(args);
			if (args[0] === '-4' && args[1] === 'route' && args[2] === 'show') {
				return { stdout: renderRoutes(), stderr: '' };
			}
			if (args[0] === '-4' && args[1] === '-o' && args[2] === 'addr') {
				return { stdout: simAddrLines.join('\n'), stderr: '' };
			}
			if (args[0] === '-4' && args[1] === 'route' && args[2] === 'replace') {
				if (failNextIpReplace) {
					failNextIpReplace = false;
					throw new Error('RTNETLINK answers: Network is unreachable');
				}
				const parsed = parseCmdRoute(args);
				simKernelRoutes = simKernelRoutes.filter(
					(r) => !(r.dst === parsed.dst && (r.metric ?? null) === parsed.metric),
				);
				simKernelRoutes.push({
					dst: parsed.dst,
					gateway: parsed.gateway,
					dev: parsed.dev,
					proto: 'static',
					scope: 'global',
					metric: parsed.metric,
					src: '',
					onlink: parsed.onlink,
					linkdown: false,
				});
				return { stdout: '', stderr: '' };
			}
			if (args[0] === '-4' && args[1] === 'route' && args[2] === 'del') {
				assert(!args.includes('proto'), 'ip -4 route del 不应强带 proto static，以兼容 proto boot 等清理');
				const parsed = parseCmdRoute(args);
				const idx = simKernelRoutes.findIndex(
					(r) => r.dst === parsed.dst && (r.metric ?? null) === parsed.metric && r.dev === parsed.dev,
				);
				if (idx < 0) {
					throw new Error('RTNETLINK answers: No such process');
				}
				simKernelRoutes.splice(idx, 1);
				return { stdout: '', stderr: '' };
			}
			if (args[0] === 'route' && args[1] === 'get') {
				const target = args[2]!;
				const sdncRoute = simKernelRoutes.find((r) => r.dst === '10.202.8.0/25');
				if (target === '10.202.8.25' && sdncRoute) {
					return { stdout: `10.202.8.25 via ${sdncRoute.gateway} dev ${sdncRoute.dev} src 10.205.16.232 uid 0`, stderr: '' };
				}
				return { stdout: '', stderr: '' };
			}
			return { stdout: '', stderr: '' };
		},
	};

	// 4. 网关校验（多 IPv4 子网 + 广播/本机 IP 拦截 + onlink 规则）
	await assertRejectsCode(
		() =>
			createMgmtRoute({
				paths,
				input: { dst: '10.202.8.0/25', gateway: '10.205.16.232', dev: 'eth0', onlink: true },
				deps: simDeps,
			}),
		400,
		'本机自身接口地址',
		'禁止网关设为本机自身 IP',
	);
	await assertRejectsCode(
		() =>
			createMgmtRoute({
				paths,
				input: { dst: '10.202.8.0/25', gateway: '10.205.16.255', dev: 'eth0', onlink: true },
				deps: simDeps,
			}),
		400,
		'广播地址',
		'禁止网关设为广播地址',
	);
	// 非直连网关在后端强制按 onlink 下发：不再拦截，返回警告提示并在删除清理后继续测试
	const outOfSubRes = await createMgmtRoute({
		paths,
		input: { dst: '10.205.99.0/24', gateway: '10.205.99.1', dev: 'eth0' },
		deps: simDeps,
	});
	assert(
		outOfSubRes.ok && outOfSubRes.route.onlink === true && (outOfSubRes.warnings?.length ?? 0) > 0,
		'非直连网关应强制开启 onlink 下发并给出非阻断提示',
	);
	await deleteMgmtRoute({ paths, id: outOfSubRes.route.id, deps: simDeps });

	// 第二 IPv4 172.16.88.2/30 子网内网关 172.16.88.1 同样强制开启 onlink 并无警告通过
	const resSecondSub = await createMgmtRoute({
		paths,
		input: { dst: '10.204.0.0/24', gateway: '172.16.88.1', dev: 'eth0' },
		deps: simDeps,
	});
	assert(
		resSecondSub.ok &&
			resSecondSub.route.dst === '10.204.0.0/24' &&
			resSecondSub.route.onlink === true &&
			(resSecondSub.warnings?.length ?? 0) === 0,
		'多 IP 接口第二子网内网关应强制带 onlink 且无告警通过',
	);

	// 5. 防自锁校验（直连网段冲突 + 跨接口劫持运维会话 + 直连网关覆盖 + DELETE 防断连）
	await assertRejectsCode(
		() =>
			createMgmtRoute({
				paths,
				input: { dst: '10.205.16.0/24', gateway: '10.205.16.1', dev: 'eth0' },
				deps: simDeps,
			}),
		400,
		'直连子网完全冲突',
		'禁止覆盖 proto kernel 直连网段',
	);
	await assertRejectsCode(
		() =>
			createMgmtRoute({
				paths,
				input: { dst: '10.250.1.0/24', gateway: '10.205.16.1', dev: 'eth0' },
				requestLocalAddress: '::ffff:10.16.163.158',
				requestRemoteAddress: '::ffff:10.250.1.50',
				deps: simDeps,
			}),
		400,
		'跨接口（eth0）重路由',
		'禁止跨口重路由覆盖远程运维访问源 IP',
	);
	await assertRejectsCode(
		() =>
			createMgmtRoute({
				paths,
				input: { dst: '10.16.163.152/30', gateway: '10.16.163.153', dev: 'eth1' },
				requestLocalAddress: '::ffff:10.16.163.158',
				requestRemoteAddress: '::ffff:10.16.163.155',
				deps: simDeps,
			}),
		400,
		'覆盖直连网段',
		'禁止对直连会话源 IP 加网关静态路由',
	);

	// 6. CRUD + adopt + metric/dst 变更先增后删 + 失败不落盘 + DELETE 防断连
	const createdSdnc = await createMgmtRoute({
		paths,
		input: {
			dst: '10.202.8.0/25',
			gateway: '10.205.16.1',
			dev: 'eth0',
			onlink: true,
			comment: '能力池 SDNC',
		},
		requestLocalAddress: '::ffff:10.16.163.158',
		requestRemoteAddress: '::ffff:10.250.0.88',
		deps: simDeps,
	});
	assert(createdSdnc.ok && !createdSdnc.adopted, '应新建 SDNC 管理口路由');

	// adopt 已有的手工静态路由 10.203.0.0/24
	const adopted = await createMgmtRoute({
		paths,
		input: { dst: '10.203.0.0/24', gateway: '10.205.16.1', dev: 'eth0' },
		deps: simDeps,
	});
	assert(adopted.ok && adopted.adopted === true && adopted.route.onlink === true, '已有手工 static 同 dst 应平滑纳管 adopted=true');

	// 纳管跳板静态路由后，若当前运维访问正落在该网段，DELETE 应被防自锁拦下
	const bastionRoute = await createMgmtRoute({
		paths,
		input: { dst: '10.250.0.0/24', gateway: '10.16.163.153', dev: 'eth1' },
		deps: simDeps,
	});
	await assertRejectsCode(
		() =>
			deleteMgmtRoute({
				paths,
				id: bastionRoute.route.id,
				requestLocalAddress: '::ffff:10.16.163.158',
				requestRemoteAddress: '::ffff:10.250.0.88',
				deps: simDeps,
			}),
		400,
		'承载您访问控制台',
		'DELETE 正在承载当前非直连会话的路由应被拦截',
	);
	// 换另一台非该网段运维终端即可正常删除
	const delBastion = await deleteMgmtRoute({
		paths,
		id: bastionRoute.route.id,
		requestLocalAddress: '::ffff:10.16.163.158',
		requestRemoteAddress: '::ffff:10.16.163.155',
		deps: simDeps,
	});
	assert(delBastion.ok, '未承载当前访问的路由应允许删除');

	// 编辑仅变更 metric：必须作为新 FIB 主键执行 replace(新) -> del(旧 metric)
	ipInvocations.length = 0;
	const updMetric = await updateMgmtRoute({
		paths,
		id: createdSdnc.route.id,
		input: { dst: '10.202.8.0/25', gateway: '10.205.16.1', dev: 'eth0', onlink: true, metric: 50, comment: '调优' },
		deps: simDeps,
	});
	assert(updMetric.route.metric === 50, 'metric 应更新为 50');
	assert(
		ipInvocations.some((c) => c[2] === 'replace' && c.includes('50')) &&
			ipInvocations.some((c) => c[2] === 'del' && !c.includes('50')),
		'变更 metric 必须先 replace 新 metric 再 del 旧 metric',
	);
	assert(
		simKernelRoutes.filter((r) => r.dst === '10.202.8.0/25').length === 1,
		'变更 metric 后内核不应残留旧路由',
	);

	// 变更 dst 且 ip replace 失败时，旧路由与持久化均不受损
	failNextIpReplace = true;
	await assertRejectsCode(
		() =>
			updateMgmtRoute({
				paths,
				id: updMetric.route.id,
				input: { dst: '10.202.9.0/24', gateway: '10.205.16.1', dev: 'eth0', onlink: true, metric: 50 },
				deps: simDeps,
			}),
		500,
		'内核路由更新失败',
		'replace 失败应中断并返回 500',
	);
	const overviewAfterFail = await getMgmtRoutesOverview({
		paths,
		requestLocalAddress: '::ffff:10.16.163.158',
		deps: simDeps,
	});
	assert(
		overviewAfterFail.routes.some((r) => r.dst === '10.202.8.0/25' && r.status === 'active'),
		'内核更新失败不得破坏原有托管与内核路由',
	);
	assert(
		overviewAfterFail.routes.find((r) => r.dst === '10.202.8.0/25')?.matches_control_plane === true,
		'命中 SDN Console 的路由应标注 matches_control_plane',
	);
	assert(overviewAfterFail.control_plane.sdnc_ok && overviewAfterFail.control_plane.sdnc_dev === 'eth0', '诊断应识别 eth0');

	// 7. Reconcile：空文件零开销跳过；缺路由时自动补回；接口 DOWN / vfio 时不强刷
	simKernelRoutes = simKernelRoutes.filter((r) => r.dst !== '10.202.8.0/25');
	const recRes = await reconcileMgmtRoutes({ paths, deps: simDeps });
	assert(recRes.applied === 1 && recRes.skipped === 2, `预期补回 1 条且跳过 2 条，实际 ${JSON.stringify(recRes)}`);
	assert(simKernelRoutes.some((r) => r.dst === '10.202.8.0/25' && r.metric === 50 && r.onlink), '应已精确补回内核路由');

	// 接口 down 时跳过
	simKernelRoutes = simKernelRoutes.filter((r) => r.dst !== '10.202.8.0/25');
	simOsNics[0]!.operstate = 'down';
	const recDown = await reconcileMgmtRoutes({ paths, deps: simDeps });
	assert(recDown.applied === 0 && recDown.skipped_not_ready === 1, '接口 down 时应标 skipped_not_ready');
	simOsNics[0]!.operstate = 'up';
	await reconcileMgmtRoutes({ paths, deps: simDeps });

	// 删除一条测试路由在外部不存在时按幂等删除成功
	simKernelRoutes = simKernelRoutes.filter((r) => r.dst !== '10.204.0.0/24');
	const delMissing = await deleteMgmtRoute({ paths, id: resSecondSub.route.id, deps: simDeps });
	assert(delMissing.ok, '外部已被移除的托管路由应允许幂等删除清理');

	// 空路由文件时 zero-exec fast path
	const emptyPaths = { ...paths, mgmtRoutesConf: path.join(tmpRoot, 'missing_routes.json') };
	ipInvocations.length = 0;
	const recEmpty = await reconcileMgmtRoutes({ paths: emptyPaths, deps: simDeps });
	assert(recEmpty.total === 0 && ipInvocations.length === 0, '无托管路由时不得执行任何 ip 外部命令');

	// 8. 与 resolveMgmtProtectionContext 联动（即使未配 SDNC 地址，承载管理路由的 eth0 仍须纳入 protectedMgmtPcis）
	const noSdncPaths = { ...paths, vrcontrolConf: path.join(tmpRoot, 'empty_vrcontrol.conf') };
	fs.writeFileSync(noSdncPaths.vrcontrolConf, '{}', 'utf8');
	const freshState: Record<string, unknown> = { mgmt_pci: '0000:00:0b.0', os_nic_attach_pci: ['0000:00:07.0', '0000:00:08.0'] };
	const protCtx = await resolveMgmtProtectionContext({
		paths: noSdncPaths,
		state: freshState,
		pciNics: simPciNics,
		requestLocalAddress: '::ffff:10.16.163.158',
		persistFromSession: true,
		deps: simDeps.probeDeps,
	});
	assert(
		protCtx.mgmtRoutePcis.includes('0000:00:0a.0') && protCtx.protectedMgmtPcis.includes('0000:00:0a.0'),
		'即使未填 SDNC 地址，挂载管理口静态路由的 0000:00:0a.0 仍须受保护不得进 VPP',
	);

	// 9. 代码评审回归验证：unknown 状态、proto boot 纳管删除、LPM 防断连、漂移参数提示
	// 9a. operstate === 'unknown'（KVM/bridge/VLAN 常见）但内核路由生效时，应为 active 且可对账
	simOsNics[0]!.operstate = 'unknown';
	const ovUnknown = await getMgmtRoutesOverview({ paths, requestLocalAddress: '::ffff:10.16.163.158', deps: simDeps });
	assert(
		ovUnknown.routes.find((r) => r.dst === '10.202.8.0/25')?.status === 'active',
		'operstate=unknown 且内核有路由时不应误判为 iface_down',
	);
	simKernelRoutes = simKernelRoutes.filter((r) => r.dst !== '10.202.8.0/25');
	const recUnknown = await reconcileMgmtRoutes({ paths, deps: simDeps });
	assert(recUnknown.applied === 1, 'operstate=unknown 接口缺失路由时应允许自动补回');
	simOsNics[0]!.operstate = 'up';

	// 9b. proto boot（或省略 proto）路由应支持 adopt 且删除不带 proto static
	simKernelRoutes.push({
		dst: '198.51.100.128/26',
		gateway: '10.205.16.1',
		dev: 'eth0',
		proto: 'boot',
		scope: 'global',
		metric: null,
		src: '',
		onlink: false,
		linkdown: false,
	});
	const adoptedBoot = await createMgmtRoute({
		paths,
		input: { dst: '198.51.100.128/26', gateway: '10.205.16.1', dev: 'eth0', onlink: false },
		deps: simDeps,
	});
	assert(adoptedBoot.ok && adoptedBoot.adopted === true, 'proto boot 路由应可被平滑纳管');
	const delBoot = await deleteMgmtRoute({ paths, id: adoptedBoot.route.id, deps: simDeps });
	assert(delBoot.ok, '纳管 proto boot 路由后应可正常删除');

	// 9c. LPM 防自锁：对跨网段已直连客户端 10.16.163.155（eth1 /29），允许在 eth0 添加宽泛聚合 10.0.0.0/8，
	//     但禁止在 eth1 添加覆盖它的更明细 10.16.163.152/30
	const aggAllow = await createMgmtRoute({
		paths,
		input: { dst: '10.0.0.0/8', gateway: '10.205.16.1', dev: 'eth0' },
		requestLocalAddress: '::ffff:10.16.163.158',
		requestRemoteAddress: '::ffff:10.16.163.155',
		deps: simDeps,
	});
	assert(aggAllow.ok, '存在更明细 /29 直连时，在其他管理口添加宽泛聚合 10.0.0.0/8 不应被误杀');
	await deleteMgmtRoute({ paths, id: aggAllow.route.id, deps: simDeps });

	await assertRejectsCode(
		() =>
			createMgmtRoute({
				paths,
				input: { dst: '10.16.163.152/30', gateway: '10.16.163.153', dev: 'eth1' },
				requestLocalAddress: '::ffff:10.16.163.158',
				requestRemoteAddress: '::ffff:10.16.163.155',
				deps: simDeps,
			}),
		400,
		'覆盖直连网段',
		'更明细 /30 覆盖直连会话客户端应被拦截',
	);

	// 9d. 同网段参数不一致漂移提示
	simKernelRoutes = simKernelRoutes.map((r) =>
		r.dst === '10.202.8.0/25' ? { ...r, gateway: '10.205.16.254' } : r,
	);
	const ovDrift = await getMgmtRoutesOverview({ paths, requestLocalAddress: '::ffff:10.16.163.158', deps: simDeps });
	const driftedView = ovDrift.routes.find((r) => r.dst === '10.202.8.0/25');
	assert(
		driftedView?.status === 'missing' && Boolean(driftedView.status_detail?.includes('参数不一致')),
		'内核存在同网段但网关不一致路由时应提示参数不一致',
	);
	assert(
		ovDrift.control_plane.sdnc_route_mode === 'static',
		`静态路由命中控制器应返回 sdnc_route_mode=static，实际 ${ovDrift.control_plane.sdnc_route_mode}`,
	);

	// 9e. 控制器路由模式判定（direct / default / none）
	const ovDirect = await getMgmtRoutesOverview({
		paths,
		requestLocalAddress: '::ffff:10.16.163.158',
		deps: {
			...simDeps,
			serviceReachability: { sdnc_console: true, sdnc_csmctl: true },
			probeDeps: { ...simDeps.probeDeps, sdncConsoleBase: 'http://10.205.16.50:5001', sdncCsmctlAddress: '10.205.16.50:8016' },
			execFileAsync: async (file, args) => {
				if (args[0] === 'route' && args[1] === 'get' && args[2] === '10.205.16.50') {
					return { stdout: '10.205.16.50 dev eth0 src 10.205.16.232 uid 0', stderr: '' };
				}
				return simDeps.execFileAsync!(file, args, { timeout: 3000 });
			},
		},
	});
	assert(
		ovDirect.control_plane.sdnc_route_mode === 'direct' && ovDirect.control_plane.sdnc_reachable === true,
		`直连控制器应识别为 direct，实际 ${ovDirect.control_plane.sdnc_route_mode}`,
	);

	simKernelRoutes.push({
		dst: '0.0.0.0/0',
		gateway: '10.205.16.1',
		dev: 'eth0',
		proto: 'static',
		scope: 'global',
		metric: null,
		src: '',
		onlink: false,
		linkdown: false,
	});
	const ovDefault = await getMgmtRoutesOverview({
		paths,
		requestLocalAddress: '::ffff:10.16.163.158',
		deps: {
			...simDeps,
			serviceReachability: { sdnc_console: true, sdnc_csmctl: true },
			probeDeps: { ...simDeps.probeDeps, sdncConsoleBase: 'http://198.51.100.50:5001', sdncCsmctlAddress: null },
			execFileAsync: async (file, args) => {
				if (args[0] === 'route' && args[1] === 'get' && args[2] === '198.51.100.50') {
					return { stdout: '198.51.100.50 via 10.205.16.1 dev eth0 src 10.205.16.232 uid 0', stderr: '' };
				}
				return simDeps.execFileAsync!(file, args, { timeout: 3000 });
			},
		},
	});
	assert(ovDefault.control_plane.sdnc_route_mode === 'default', `命中默认路由应识别为 default，实际 ${ovDefault.control_plane.sdnc_route_mode}`);
	simKernelRoutes = simKernelRoutes.filter((r) => r.dst !== '0.0.0.0/0');

	const ovNone = await getMgmtRoutesOverview({
		paths,
		requestLocalAddress: '::ffff:10.16.163.158',
		deps: {
			...simDeps,
			probeDeps: { ...simDeps.probeDeps, sdncConsoleBase: 'http://198.51.100.50:5001', sdncCsmctlAddress: null },
		},
	});
	assert(ovNone.control_plane.sdnc_route_mode === 'none', `无路由时应识别为 none，实际 ${ovNone.control_plane.sdnc_route_mode}`);
} finally {
	fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log('mgmtRoutes.selftest: OK');
