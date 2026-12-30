/**
 * 手工回归：npx tsx src/services/network/nicPoolOccupation.selftest.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Paths } from '../../vrwizard.js';
import {
	analyzeControllerBakOccupation,
	analyzeRunningConfigOccupation,
	detectControllerBakFiles,
	probeRemovePcisOccupation,
} from './nicPoolOccupation.js';

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

const cleanRc = [
	'!',
	'interface GigabitEthernet 0/7/0',
	' no shutdown',
	'!',
	'interface GigabitEthernet 0/8/0',
	' shutdown',
	'!',
].join('\n');
const cleanOcc = analyzeRunningConfigOccupation(cleanRc, 'GigabitEthernet 0/7/0');
assert(!cleanOcc.inUse && cleanOcc.reasons.length === 0 && cleanOcc.subinterfaces.length === 0, '干净 no shutdown 不得误判为占用');
assert(!analyzeRunningConfigOccupation(cleanRc, 'GigabitEthernet 0/8/0').inUse, '干净 shutdown 不得误判为占用');

const busyRc = [
	'!',
	'interface GigabitEthernet 0/a/0',
	' vrf 10001',
	' vrf enable',
	' ip address 10.16.163.179/29',
	' ipv6 nd proxy 240e::1',
	' vrrp vrid 1 priority 100',
	' acl 100 in',
	' nat outside address-group 6',
	' no shutdown',
	'!',
	'interface GigabitEthernet 0/a/0.200',
	' dot1q 200',
	' ip address 192.168.200.1/24',
	'!',
	'interface GigabitEthernet 0/b/0',
	' ip address dhcp',
	' no shutdown',
	'!',
	'ip route 0.0.0.0/0 dev GigabitEthernet 0/c/0 priority 100',
	'!',
].join('\n');

const busyA = analyzeRunningConfigOccupation(busyRc, 'GigabitEthernet 0/a/0');
assert(busyA.inUse, '0/a/0 应判定占用');
assert(busyA.subinterfaces.includes('GigabitEthernet 0/a/0.200'), '应识别下挂子接口');
assert(busyA.reasons.some((r) => r.includes('VRF')), '应识别 VRF');
assert(busyA.reasons.some((r) => r.includes('VRRP')), '应识别 VRRP');
assert(busyA.reasons.some((r) => r.includes('ACL')), '应识别 ACL');
assert(busyA.reasons.some((r) => r.includes('NAT')), '应识别 NAT');
assert(busyA.reasons.some((r) => r.includes('ND Proxy')), '应识别 IPv6 ND Proxy');

const busyB = analyzeRunningConfigOccupation(busyRc, 'GigabitEthernet0/b/0');
assert(busyB.inUse && busyB.reasons.some((r) => r.includes('DHCP')), '紧贴口名匹配并识别 DHCP');

const busyC = analyzeRunningConfigOccupation(busyRc, 'GigabitEthernet 0/c/0');
assert(busyC.inUse && busyC.reasons.some((r) => r.includes('静态路由引用')), '应识别静态路由 dev 引用');

const bakFiles = [
	{
		filename: '792645000386710672.bak',
		content: {
			interfaces_GigabitEthernet: [{ name: 'GigabitEthernet 0/7/0', ipv4_static: '23.1.1.3/24' }],
			subinterfaces_GigabitEthernet: [{ name: 'GigabitEthernet 0/7/0.100' }],
			pe: { publicConfig: { wanName: 'GigabitEthernet 0/8/0' } },
			ipsec_preset: { wan_interface: 'GigabitEthernet 0/a/0', lan_interface: 'GigabitEthernet 0/b/0' },
		},
	},
];
const bak7 = analyzeControllerBakOccupation(bakFiles, 'GigabitEthernet 0/7/0');
assert(bak7.managedByController && bak7.subinterfaces.includes('GigabitEthernet 0/7/0.100'), 'bak 应识别物理口与子接口');
const bak8 = analyzeControllerBakOccupation(bakFiles, 'GigabitEthernet 0/8/0');
assert(bak8.managedByController, 'bak 应识别 pe.publicConfig.wanName');
const bakA = analyzeControllerBakOccupation(bakFiles, 'GigabitEthernet 0/a/0');
const bakB = analyzeControllerBakOccupation(bakFiles, 'GigabitEthernet 0/b/0');
assert(bakA.managedByController && bakB.managedByController, 'bak 应识别 ipsec_preset wan/lan 引用');
const bak9 = analyzeControllerBakOccupation(bakFiles, 'GigabitEthernet 0/9/0');
assert(!bak9.managedByController, '未引用口不得误判');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paas-bak-detect-'));
try {
	const dir = path.join(tmp, 'rhos', 'etc', 'agent', 'download');
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'abc.bak'), '{}', 'utf8');
	fs.writeFileSync(path.join(dir, 'ignore.txt'), 'hi', 'utf8');
	const detected = detectControllerBakFiles({ base: tmp } as Paths);
	assert(detected.length === 1 && detected[0] === 'abc.bak', '仅应检测 .bak 文件');

	const probed = await probeRemovePcisOccupation({ base: tmp } as Paths, ['0000:00:07.0'], {
		runningOutput: cleanRc,
		vppAddressOutput: 'GigabitEthernet0/7/0 (up):\n  L3 23.1.1.3/24\n  L3 fe80::1/64\n',
		bakFiles,
	});
	assert(probed.length === 1 && probed[0]!.in_use && probed[0]!.managed_by_controller, 'probe 应汇总 bak 与 VPP 地址');
	assert(probed[0]!.reasons.some((r) => r.includes('23.1.1.3/24')), '应包含 VPP 非 link-local IP');
	assert(!probed[0]!.reasons.some((r) => r.includes('fe80::1')), '应忽略 link-local IPv6');
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('nicPoolOccupation.selftest: ok');
