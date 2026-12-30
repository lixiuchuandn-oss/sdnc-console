/**
 * 手工回归：npx tsx src/services/network/nicIdentity.selftest.ts
 */
import { buildNicRolesSnapshot } from '../../nicRolesSnapshot.js';
import {
	defaultMgmtPciFromOs,
	listVfioBoundPcis,
	readNicIdentity,
	resolvePoolReleasePcis,
	roleForPci,
} from './nicIdentity.js';

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

const pciNics = [
	{ pci: '0000:00:03.0', ifnames: ['ens3'], macs: [] },
	{ pci: '0000:00:07.0', ifnames: ['ens7'], macs: [] },
	{ pci: '0000:00:03.1', ifnames: [], macs: [] },
];

const mgmt = defaultMgmtPciFromOs(pciNics);
assert(mgmt === '0000:00:03.0', 'mgmt 默认应取仍有 OS netdev 的口，而非热加空 ifname 口');

const id = readNicIdentity({
	mgmt_pci: '0000:00:03.0',
	control_plane_pci: '0000:00:09.0',
});
assert(roleForPci('0000:00:03.0', id) === 'mgmt', 'roleForPci mgmt');
assert(roleForPci('0000:00:09.0', id) === 'control_plane', 'roleForPci control_plane');
assert(roleForPci('0000:00:07.0', id) === null, '业务口不得再赋 wan/lan 身份');
assert(roleForPci('0000:00:03.1', id) === null, '无身份 PCI 不得赋 role');

const sameMgmtCp = readNicIdentity({ mgmt_pci: '0000:00:03.0', control_plane_pci: '0000:00:03.0' });
assert(roleForPci('0000:00:03.0', sameMgmtCp) === 'mgmt', '访问口与控制面同口时应标 mgmt');

const vfioList = listVfioBoundPcis(
	[
		{ pci: '0000:00:03.0', ifnames: ['ens3'], macs: [], driver: 'virtio-pci' },
		{ pci: '0000:00:07.0', ifnames: [], macs: [], driver: 'vfio-pci' },
		{ pci: '0000:00:08.0', ifnames: [], macs: [] },
	],
	(pci) => (pci === '0000:00:08.0' ? 'vfio-pci' : pci === '0000:00:07.0' ? 'vfio-pci' : 'virtio-pci'),
);
assert(
	vfioList.length === 2 && vfioList.includes('0000:00:07.0') && vfioList.includes('0000:00:08.0'),
	'listVfioBoundPcis 应返回全部 vfio-pci 口',
);

const snap = await buildNicRolesSnapshot({
	pcis: ['0000:00:02.0', '0000:00:03.0', '0000:00:07.0', '0000:00:08.0', '0000:00:09.0'],
	attachPci: ['0000:00:07.0', '0000:00:08.0'],
	identity: {
		mgmtPci: '0000:00:03.0',
		controlPlanePci: '0000:00:09.0',
	},
});
const roleByPci = new Map(snap.roles.map((r) => [String(r.pci), r.role ?? null]));
const attachedByPci = new Map(snap.roles.map((r) => [String(r.pci), Boolean(r.attached)]));
assert(roleByPci.get('0000:00:02.0') == null, '未入池业务口无 role');
assert(roleByPci.get('0000:00:03.0') === 'mgmt', '快照 mgmt 按 identity');
assert(roleByPci.get('0000:00:09.0') === 'control_plane', '快照 control_plane 按 identity');
assert(roleByPci.get('0000:00:07.0') == null && attachedByPci.get('0000:00:07.0') === true, '业务口无 wan/lan role，仅 attached=true');
assert(roleByPci.get('0000:00:08.0') == null && attachedByPci.get('0000:00:08.0') === true, '业务口无 wan/lan role，仅 attached=true');

const noRelease = resolvePoolReleasePcis({
	prevAttachPci: [],
	dataplaneCandidatePcis: [],
	protectedMgmtPcis: ['0000:00:03.0'],
	targetAttachPci: ['0000:00:07.0', '0000:00:08.0'],
});
assert(noRelease.length === 0, '无遗留/无移除时待释放集应为空');

const released = resolvePoolReleasePcis({
	prevAttachPci: ['0000:00:07.0', '0000:00:08.0', '0000:00:03.1'],
	protectedMgmtPcis: ['0000:00:03.0'],
	targetAttachPci: ['0000:00:07.0', '0000:00:08.0'],
});
assert(released.length === 1 && released[0] === '0000:00:03.1', '应释放上次 attach 中移出池的口');

const releasedGhost = resolvePoolReleasePcis({
	prevAttachPci: ['0000:00:07.0'],
	dataplaneCandidatePcis: ['0000:00:07.0', '0000:00:08.0', '0000:00:09.0'],
	protectedMgmtPcis: ['0000:00:03.0', '0000:00:09.0'],
	targetAttachPci: ['0000:00:07.0'],
});
assert(
	releasedGhost.length === 1 && releasedGhost[0] === '0000:00:08.0',
	'1:1 强一致：未入池的 vfio-pci 非管理口（08.0）必须纳入释放集，且保护管理口 09.0 排除在外',
);

const releaseAll = resolvePoolReleasePcis({
	prevAttachPci: ['0000:00:07.0', '0000:00:08.0'],
	dataplaneCandidatePcis: ['0000:00:07.0', '0000:00:08.0'],
	protectedMgmtPcis: ['0000:00:03.0'],
	targetAttachPci: [],
});
assert(releaseAll.length === 2, '目标池为空时应释放全部非管理口');

console.log('nicIdentity.selftest: ok');
