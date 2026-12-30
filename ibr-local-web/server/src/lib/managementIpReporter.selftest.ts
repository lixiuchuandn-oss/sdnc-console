/**
 * 手工回归：npx tsx src/lib/managementIpReporter.selftest.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Paths, PciNic } from '../vrwizard.js';
import {
	readManagementIpOverride,
	resolveMgmtIpv4Detailed,
	shouldSkipDuplicateManagementIpReport,
} from './managementIpReporter.js';

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

assert(
	shouldSkipDuplicateManagementIpReport({
		label: 'interval',
		uuid: 'u1',
		ip: '10.1.1.1',
		lastUuid: 'u1',
		lastIp: '10.1.1.1',
	}),
	'同 uuid+IP 的周期心跳应跳过',
);
assert(
	!shouldSkipDuplicateManagementIpReport({
		label: 'interval',
		uuid: 'u2',
		ip: '10.1.1.1',
		lastUuid: 'u1',
		lastIp: '10.1.1.1',
	}),
	'uuid 变了即使 IP 相同也必须重报',
);
assert(
	!shouldSkipDuplicateManagementIpReport({
		label: 'identity-save',
		uuid: 'u1',
		ip: '10.1.1.1',
		lastUuid: 'u1',
		lastIp: '10.1.1.1',
	}),
	'身份保存必须实报',
);
assert(
	!shouldSkipDuplicateManagementIpReport({
		label: 'nic-apply',
		uuid: 'u1',
		ip: '10.1.1.1',
		lastUuid: 'u1',
		lastIp: '10.1.1.1',
	}),
	'网卡变更动作(nic-apply)必须实报',
);
assert(
	!shouldSkipDuplicateManagementIpReport({
		label: 'startup',
		uuid: 'u1',
		ip: '10.1.1.1',
		lastUuid: 'u1',
		lastIp: '10.1.1.1',
	}),
	'启动上报必须实报',
);
assert(
	!shouldSkipDuplicateManagementIpReport({
		label: 'delete-clear-finish',
		uuid: 'u1',
		ip: '10.1.1.1',
		lastUuid: 'u1',
		lastIp: '10.1.1.1',
	}),
	'删实例清 finish 必须实报',
);
assert(
	!shouldSkipDuplicateManagementIpReport({
		label: 'sdnc-config-save',
		uuid: 'u1',
		ip: '10.1.1.1',
		lastUuid: 'u1',
		lastIp: '10.1.1.1',
	}),
	'修改 SDNC/CSMCTL 配置(sdnc-config-save)必须实报',
);
assert(
	shouldSkipDuplicateManagementIpReport({
		label: 'interval',
		uuid: 'u1',
		ip: '',
		lastUuid: '',
		lastIp: '',
	}),
	'没有管理口 IP 时应跳过',
);

// M2 resolveMgmtIpv4Detailed：严禁全量 pcis[0]（尤其小 BDF vfio-pci），并按优先级解析
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paas-mgmt-ip-'));
try {
	const vrConf = path.join(tmpDir, 'vrcontrol.conf');
	fs.writeFileSync(
		vrConf,
		JSON.stringify({
			sdnc_console_base: 'http://10.202.8.25:5001',
			sdnc_csmctl_address: '10.202.8.25:8016',
			management_ip_override: '172.30.1.99/24',
		}),
		'utf8',
	);
	const paths = { base: tmpDir, vrcontrolConf: vrConf } as Paths;
	assert(readManagementIpOverride(paths, {}) === '172.30.1.99', 'vrcontrol.conf override 应生效并去掩码');

	const mockPciNics: PciNic[] = [
		{ pci: '0000:00:02.0', ifnames: [], macs: [], driver: 'vfio-pci' },
		{ pci: '0000:00:03.0', ifnames: ['ens3'], macs: [], driver: 'virtio-pci' },
		{ pci: '0000:00:09.0', ifnames: ['ens9'], macs: [], driver: 'virtio-pci' },
	];
	const readDriver = (pci: string) => (pci === '0000:00:02.0' ? 'vfio-pci' : 'virtio-pci');
	const mockOsState = {
		ens3: { ipv4: '192.168.100.10/24', pci: '0000:00:03.0' },
		ens9: { ipv4: '10.23.5.109/24', pci: '0000:00:09.0' },
		docker0: { ipv4: '172.17.0.1/16', pci: '' },
	};

	const rOverride = await resolveMgmtIpv4Detailed(paths, {
		state: { mgmt_pci: '0000:00:03.0' },
		rolesConf: null,
		pciNicsDetailed: mockPciNics,
		osNicState: mockOsState,
		env: { MANAGEMENT_IP_OVERRIDE: '172.30.1.88' },
		probeDeps: { platform: 'linux', readPciDriver: readDriver },
	});
	assert(rOverride.ip === '172.30.1.99' && rOverride.source === 'override', '配置管理 IP 覆盖优先级最高（conf > env > route）');

	fs.writeFileSync(
		vrConf,
		JSON.stringify({
			sdnc_console_base: 'http://10.202.8.25:5001',
			sdnc_csmctl_address: '10.202.8.26:8016',
		}),
		'utf8',
	);
	const rDualRoute = await resolveMgmtIpv4Detailed(paths, {
		state: { mgmt_pci: '0000:00:03.0' },
		rolesConf: null,
		pciNicsDetailed: mockPciNics,
		osNicState: mockOsState,
		env: {},
		probeDeps: {
			platform: 'linux',
			readPciDriver: readDriver,
			execFileAsync: async (_f, args) => {
				if (args.includes('10.202.8.25')) {
					return { stdout: '10.202.8.25 via 10.23.5.1 dev ens9 src 10.23.5.109 uid 0', stderr: '' };
				}
				return { stdout: '', stderr: '' };
			},
		},
	});
	assert(
		rDualRoute.ip === '10.23.5.109' && rDualRoute.source === 'route_sdnc' && rDualRoute.pci === '0000:00:09.0',
		'双口分离且前排存在 vfio-pci 时，应按 ip route get 返回 NIC-B IP_B',
	);

	// 当 route dev 指向虚拟接口且不能下追到 os_resident 时拒绝，并回退到 state.mgmt_pci
	const rVirtualRejected = await resolveMgmtIpv4Detailed(paths, {
		state: { mgmt_pci: '0000:00:03.0' },
		rolesConf: null,
		pciNicsDetailed: mockPciNics,
		osNicState: mockOsState,
		env: {},
		probeDeps: {
			platform: 'linux',
			readPciDriver: readDriver,
			sysClassNetRoot: path.join(tmpDir, 'empty-sys'),
			existsSync: () => false,
			execFileAsync: async (_f, args) => {
				if (args.includes('10.202.8.25')) {
					return { stdout: '10.202.8.25 dev docker0 src 172.17.0.1 uid 0', stderr: '' };
				}
				return { stdout: '', stderr: '' };
			},
		},
	});
	assert(
		rVirtualRejected.ip === '192.168.100.10' && rVirtualRejected.source === 'mgmt_pci',
		'route dev 为虚拟口时不得上报 docker0，应回退到 state.mgmt_pci (NIC-A)',
	);

	// state.mgmt_pci 也不存在时：默认路由 -> os_phys（跳过小 BDF vfio 02.0 和 docker0）
	fs.writeFileSync(vrConf, '{}', 'utf8');
	const rOsPhysFallback = await resolveMgmtIpv4Detailed(paths, {
		state: {},
		rolesConf: null,
		pciNicsDetailed: [
			{ pci: '0000:00:01.0', ifnames: [], macs: [], driver: 'vfio-pci' },
			{ pci: '0000:00:03.0', ifnames: ['ens3'], macs: [], driver: 'virtio-pci' },
		],
		osNicState: {
			docker0: { ipv4: '172.17.0.1/16', pci: '' },
			ens3: { ipv4: '192.168.100.10/24', pci: '0000:00:03.0' },
		},
		env: {},
		probeDeps: {
			platform: 'linux',
			readPciDriver: (pci) => (pci === '0000:00:01.0' ? 'vfio-pci' : 'virtio-pci'),
			execFileAsync: async () => ({ stdout: '', stderr: '' }),
		},
	});
	assert(
		rOsPhysFallback.ip === '192.168.100.10' && rOsPhysFallback.source === 'os_phys',
		'兜底只走 os_resident 物理口，不得返回 docker0 或 vfio',
	);

	// 仅配置 CSMCTL 时按 route_csmctl 上报；回环 override 127.0.0.1 被忽略并安全落入路由事实
	const origWarn = console.warn;
	console.warn = () => {};
	try {
		fs.writeFileSync(
			vrConf,
			JSON.stringify({
				sdnc_csmctl_address: '10.202.8.26:8016',
				management_ip_override: '127.0.0.1',
			}),
			'utf8',
		);
		assert(readManagementIpOverride(paths, {}) === '', '回环 127.0.0.1 覆盖应被忽略');
		const rCsmctlOnly = await resolveMgmtIpv4Detailed(paths, {
			state: { mgmt_pci: '0000:00:03.0' },
			rolesConf: null,
			pciNicsDetailed: mockPciNics,
			osNicState: mockOsState,
			env: {},
			probeDeps: {
				platform: 'linux',
				readPciDriver: readDriver,
				execFileAsync: async (_f, args) => {
					if (args.includes('10.202.8.26')) {
						return { stdout: '10.202.8.26 via 10.23.5.1 dev ens9 src 10.23.5.109 uid 0', stderr: '' };
					}
					return { stdout: '', stderr: '' };
				},
			},
		});
		assert(
			rCsmctlOnly.ip === '10.23.5.109' && rCsmctlOnly.source === 'route_csmctl',
			'回环 override 拒绝后应落回 route_csmctl',
		);
	} finally {
		console.warn = origWarn;
	}

	// bridge 上地址通过 sysfs 下追到 state.mgmt_pci 返回 IP
	fs.writeFileSync(vrConf, '{}', 'utf8');
	const rBridgedMgmt = await resolveMgmtIpv4Detailed(paths, {
		state: { mgmt_pci: '0000:00:09.0' },
		rolesConf: null,
		pciNicsDetailed: mockPciNics,
		osNicState: { br0: { ipv4: '10.23.5.109/24', pci: '' } },
		env: {},
		probeDeps: {
			platform: 'linux',
			readPciDriver: readDriver,
			sysClassNetRoot: '/sys/class/net',
			existsSync: (p) => p === '/sys/class/net/br0/brif',
			readdirSync: (p) => (p === '/sys/class/net/br0/brif' ? ['ens9'] : []),
			execFileAsync: async () => ({ stdout: '', stderr: '' }),
		},
	});
	assert(
		rBridgedMgmt.ip === '10.23.5.109' && rBridgedMgmt.source === 'mgmt_pci',
		'bridge 上地址应通过下追映射到 state.mgmt_pci',
	);
} finally {
	fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log('managementIpReporter.selftest: ok');
