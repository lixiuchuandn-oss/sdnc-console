/**
 * 手工回归：npx tsx src/lib/managementIpReporter.selftest.ts
 */
import {
	buildReportedNicIdentityFromData,
	shouldSkipDuplicateManagementIpReport,
	splitTelemetryAddresses,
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
		uuid: 'u1',
		ip: '10.1.1.1',
		lastUuid: 'u1',
		lastIp: '10.1.1.1',
		nicFingerprint: '{"wan":{"name":"GigabitEthernet0/7/0","ipv4":"10.1.1.100/24","ipv6":"2100::100/64"}}',
		lastNicFingerprint: '{"wan":{"name":"GigabitEthernet0/7/0","ipv4":"10.1.1.99/24","ipv6":""}}',
	}),
	'WAN/LAN 身份变化时即使管理口 IP 未变也必须重报',
);
assert(
	shouldSkipDuplicateManagementIpReport({
		label: 'interval',
		uuid: 'u1',
		ip: '10.1.1.1',
		lastUuid: 'u1',
		lastIp: '10.1.1.1',
		nicFingerprint: 'same-fp',
		lastNicFingerprint: 'same-fp',
	}),
	'管理口与 NIC 指纹都未变时周期心跳应跳过',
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
		nicFingerprint: 'same-fp',
		lastNicFingerprint: 'same-fp',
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
	shouldSkipDuplicateManagementIpReport({
		label: 'interval',
		uuid: 'u1',
		ip: '',
		lastUuid: '',
		lastIp: '',
	}),
	'没有管理口 IP 时应跳过',
);

const splitMixed = splitTelemetryAddresses('10.1.1.100/24, fe80::1/64 2100::100/64');
assert(splitMixed.ipv4 === '10.1.1.100/24', `split v4 unexpected: ${splitMixed.ipv4}`);
assert(splitMixed.ipv6 === '2100::100/64', `split v6 should filter link-local: ${splitMixed.ipv6}`);

const emptySplit = splitTelemetryAddresses('未初始化');
assert(emptySplit.ipv4 === '' && emptySplit.ipv6 === '', '未初始化应为空');

const nicId = buildReportedNicIdentityFromData({
	wanPci: '0000:00:08.0',
	lanPci: '0000:00:07.0',
	rolesConf: {
		roles: [
			{ pci: '0000:00:07.0', attached: true, vbras: { name: 'GigabitEthernet0/7/0', ip: '12.1.1.1/24' } },
			{ pci: '0000:00:08.0', attached: true, vbras: { name: 'GigabitEthernet 0/8/0', ip: 'stale' } },
		],
	},
	pciNicsDetailed: [
		{ pci: '0000:00:07.0', ifnames: ['eth1'] },
		{ pci: '0000:00:08.0', ifnames: ['eth2'] },
	],
	vbrasIfTele: new Map([['GigabitEthernet0/8/0', { state: 'up', ip: '20.1.1.100/24, 2200::100/64' }]]),
});
assert(nicId !== null, 'nicId 应生成');
assert(nicId.wan.name === 'GigabitEthernet0/8/0', `wan name mismatch: ${nicId.wan.name}`);
assert(nicId.wan.ipv4 === '20.1.1.100/24', `wan v4 mismatch: ${nicId.wan.ipv4}`);
assert(nicId.wan.ipv6 === '2200::100/64', `wan v6 mismatch: ${nicId.wan.ipv6}`);
assert(nicId.lan.name === 'GigabitEthernet0/7/0' && nicId.lan.ipv4 === '12.1.1.1/24', 'lan 应回退快照');
assert(nicId.wan_pci === '0000:00:08.0' && nicId.lan_pci === '0000:00:07.0', '应保留 PCI 标识');

console.log('managementIpReporter.selftest: ok');
