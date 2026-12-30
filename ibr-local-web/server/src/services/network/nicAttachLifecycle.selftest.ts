/**
 * 手工回归：npx tsx src/services/network/nicAttachLifecycle.selftest.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	FACTORY_RESET_CONFIRM,
	POOL_SOFT_WARN_THRESHOLD,
	previewNicPoolApply,
	resetFactoryDeviceIdentity,
	runFactoryReset,
	runNicPoolApply,
} from './nicAttachLifecycle.js';
import { writeVbrasCliStartupConfig, type Paths, type PciNic } from '../../vrwizard.js';

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

const makeRouteDeps = () => ({
	platform: 'linux' as const,
	readPciDriver: (pci: string) => (pci === '0000:00:07.0' || pci === '0000:00:08.0' ? 'vfio-pci' : 'virtio-pci'),
	execFileAsync: async (_f: string, args: string[]) => {
		if (args.includes('10.202.8.25')) {
			return { stdout: '10.202.8.25 via 10.23.5.1 dev ens9 src 10.23.5.109 uid 0', stderr: '' };
		}
		return { stdout: '', stderr: '' };
	},
});

const identityRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'paas-factory-id-'));
const identityLiveDir = path.join(identityRoot, 'rhos', 'etc', 'agent');
const identityPersistDir = path.join(identityRoot, 'usr', 'local', 'src', 'vrconf');
const identityDownloadDir = path.join(identityLiveDir, 'download');
fs.mkdirSync(identityLiveDir, { recursive: true });
fs.mkdirSync(identityPersistDir, { recursive: true });
fs.mkdirSync(identityDownloadDir, { recursive: true });
const identityLive = path.join(identityLiveDir, '.checksum');
const identityPersistent = path.join(identityPersistDir, 'checksum');
const identityFinish = path.join(identityLiveDir, '.registration_finish');
const identityBak = path.join(identityDownloadDir, 'old-uuid.bak');
const identityConf = path.join(identityRoot, 'registervr.conf');
fs.writeFileSync(identityConf, '{"uuid":"old-uuid","name":"keep-me"}\n');
fs.writeFileSync(identityLive, 'old-md5\n');
fs.writeFileSync(identityPersistent, 'old-md5\n');
fs.writeFileSync(identityFinish, '');
fs.writeFileSync(identityBak, '{"vrf":[]}');
const identityPaths = { base: identityRoot, registerVrConf: identityConf } as Paths;
const identityLogs: string[] = [];
const identityOk = resetFactoryDeviceIdentity(identityPaths, identityLogs);
assert(identityOk.identityWritten && identityOk.cacheCleared, '身份模板应写成功并清缓存');
assert(!fs.existsSync(identityFinish), '成功路径应删除 finish');
assert(fs.existsSync(identityLive) && fs.readFileSync(identityLive, 'utf8') === '', 'live checksum 应为空');
assert(!fs.existsSync(identityPersistent), '应删除 persistent checksum');
assert(!fs.existsSync(identityBak), '应删除 download bak');
fs.rmSync(identityRoot, { recursive: true, force: true });

assert(FACTORY_RESET_CONFIRM === 'FACTORY_RESET', '出厂确认口令常量');
const badConfirm = await runFactoryReset({
	paths: {
		base: '.',
		stateFile: '.__selftest_state.json',
		nicRolesConf: '.__selftest_nic_roles.conf',
		registerVrConf: '.__selftest_reg.conf',
		vrcontrolConf: '.__selftest_vrcontrol.conf',
		vbrasCliSock: '.__selftest.sock',
		vbrasCliStartupConf: '.__selftest_startup.conf',
	} as Paths,
	confirm: 'wrong',
});
assert(!badConfirm.ok && String(badConfirm.error || '').includes('FACTORY_RESET'), '错误口令应提示确认短语');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paas-pool-lifecycle-'));
try {
	const paths: Paths = {
		base: root,
		stateFile: path.join(root, 'state.json'),
		nicRolesConf: path.join(root, 'nic_roles.conf'),
		registerVrConf: path.join(root, 'registervr.conf'),
		vrcontrolConf: path.join(root, 'vrcontrol.conf'),
		vbrasCliSock: path.join(root, 'cli.sock'),
		vbrasCliStartupConf: path.join(root, 'startup-config'),
		vbrasStartupConf: path.join(root, 'vbras-startup.conf'),
	};
	fs.writeFileSync(paths.vbrasStartupConf!, 'dpdk {\n\t# dev 0000:02:00.0\ndev 0000:00:07.0\ndev 0000:00:08.0\n}\n', 'utf8');
	fs.writeFileSync(paths.registerVrConf, '{"uuid":"u-old"}\n', 'utf8');
	fs.writeFileSync(paths.vrcontrolConf, JSON.stringify({ sdnc_console_base: 'http://10.202.8.25:5001' }), 'utf8');
	fs.writeFileSync(paths.vbrasCliStartupConf, '!\ninterface GigabitEthernet 0/7/0\n no shutdown\n!\n', 'utf8');
	fs.writeFileSync(
		paths.stateFile,
		JSON.stringify({
			mgmt_pci: '0000:00:03.0',
			control_plane_pci: '0000:00:09.0',
			os_nic_attach_pci: ['0000:00:07.0', '0000:00:08.0'],
			wan_pci: '0000:00:07.0',
			lan_pci: '0000:00:08.0',
			init_mode: 'static',
			extra_lans: [],
			nat_out_ifname: 'GigabitEthernet0/8/0',
		}),
		'utf8',
	);

	// 1. 超过 6 块无硬上限（8 块业务口），且触发 >= 8 块软提醒
	const manyNics: PciNic[] = [
		{ pci: '0000:00:03.0', ifnames: ['ens3'], macs: [], driver: 'virtio-pci' },
		{ pci: '0000:00:09.0', ifnames: ['ens9'], macs: [], driver: 'virtio-pci' },
	];
	const eightBiz: string[] = [];
	for (let i = 0; i < 8; i += 1) {
		const devHex = (0x10 + i).toString(16);
		const pci = `0000:00:${devHex}.0`;
		eightBiz.push(pci);
		manyNics.push({ pci, ifnames: [`ens${16 + i}`], macs: [], driver: 'virtio-pci' });
	}
	const prev8 = await previewNicPoolApply({
		paths,
		targetPcis: eightBiz,
		mgmtProbeDeps: makeRouteDeps(),
		deps: {
			listPciNics: () => manyNics,
			readPciDriver: () => 'virtio-pci',
			probeVppBoundFn: async (_p, pcis) => ({
				probes: pcis.map((pci) => ({
					pci,
					bound: false,
					in_dataplane: false,
					os_resident: true,
					driver: 'virtio-pci',
					reason: 'unbound' as const,
				})),
			}),
			probeOccupationFn: async () => [],
		},
	});
	assert(prev8.ok && prev8.add_pcis.length === 8, '超过 6 块业务口不得硬拒绝');
	assert(
		prev8.warnings.some((w) => w.includes(String(POOL_SOFT_WARN_THRESHOLD))),
		'达到 8 块应输出大页/核数软提醒',
	);

	// 2. 拒绝混入双管理口
	const blockedMgmt = await previewNicPoolApply({
		paths,
		targetPcis: ['0000:00:07.0', '0000:00:09.0'],
		mgmtProbeDeps: makeRouteDeps(),
		deps: {
			listPciNics: () => [
				{ pci: '0000:00:03.0', ifnames: ['ens3'], macs: [], driver: 'virtio-pci' },
				{ pci: '0000:00:07.0', ifnames: [], macs: [], driver: 'vfio-pci' },
				{ pci: '0000:00:08.0', ifnames: [], macs: [], driver: 'vfio-pci' },
				{ pci: '0000:00:09.0', ifnames: ['ens9'], macs: [], driver: 'virtio-pci' },
			],
		},
	});
	assert(!blockedMgmt.ok && String(blockedMgmt.error).includes('0000:00:09.0'), '目标池混入控制面管理口必须拒绝');

	// 3. 1:1 强一致 + 删口命中占用拦截 + forceCleanInUse 放行 + pokeMonitoringAgent + 不误清 keep IP + 清除废弃字段
	const baseNics: PciNic[] = [
		{ pci: '0000:00:03.0', ifnames: ['ens3'], macs: [], driver: 'virtio-pci' },
		{ pci: '0000:00:07.0', ifnames: [], macs: [], driver: 'vfio-pci' },
		{ pci: '0000:00:08.0', ifnames: [], macs: [], driver: 'vfio-pci' },
		{ pci: '0000:00:09.0', ifnames: ['ens9'], macs: [], driver: 'virtio-pci' },
		{ pci: '0000:00:0a.0', ifnames: ['ens10'], macs: [], driver: 'virtio-pci' },
	];
	const clearedPcis: string[][] = [];
	const reboundPcis: string[][] = [];
	const suppressedCalls: Array<{ pcis: string[]; allVsw?: boolean }> = [];
	let poked = 0;
	let afterRestartMounted = false;

	const blockedOcc = await runNicPoolApply({
		paths,
		targetPcis: ['0000:00:07.0', '0000:00:0a.0'],
		forceCleanInUse: false,
		mgmtProbeDeps: makeRouteDeps(),
		deps: {
			listPciNics: () => baseNics,
			readPciDriver: (pci) => (pci === '0000:00:07.0' || pci === '0000:00:08.0' ? 'vfio-pci' : 'virtio-pci'),
			probeVppBoundFn: async (_p, pcis) => ({
				probes: pcis.map((pci) => ({
					pci,
					bound: pci === '0000:00:07.0' || pci === '0000:00:08.0',
					in_dataplane: pci === '0000:00:07.0' || pci === '0000:00:08.0',
					os_resident: pci !== '0000:00:07.0' && pci !== '0000:00:08.0',
					driver: pci === '0000:00:07.0' || pci === '0000:00:08.0' ? 'vfio-pci' : 'virtio-pci',
					reason: pci === '0000:00:07.0' || pci === '0000:00:08.0' ? ('hardware' as const) : ('unbound' as const),
				})),
			}),
			probeOccupationFn: async (_p, removePcis) =>
				removePcis.map((pci) => ({
					pci,
					ifname: 'GigabitEthernet 0/8/0',
					in_use: true,
					managed_by_controller: true,
					subinterfaces: ['GigabitEthernet 0/8/0.100'],
					reasons: ['VRF 绑定 (vrf 10001)'],
				})),
		},
	});
	assert(!blockedOcc.ok && blockedOcc.in_use_blocked === true, '命中占用且未勾选确认时必须拦截');

	const applied = await runNicPoolApply({
		paths,
		targetPcis: ['0000:00:07.0', '0000:00:0a.0'],
		forceCleanInUse: true,
		mgmtProbeDeps: makeRouteDeps(),
		deps: {
			listPciNics: () => baseNics,
			readPciDriver: (pci) => (pci === '0000:00:07.0' || pci === '0000:00:08.0' ? 'vfio-pci' : 'virtio-pci'),
			probeVppBoundFn: async (_p, pcis) => ({
				probes: pcis.map((pci) => {
					const inDp = pci === '0000:00:07.0' || pci === '0000:00:08.0' || (afterRestartMounted && pci === '0000:00:0a.0');
					return {
						pci,
						bound: inDp,
						in_dataplane: inDp,
						os_resident: !inDp,
						driver: inDp ? 'vfio-pci' : 'virtio-pci',
						reason: inDp ? ('hardware' as const) : ('unbound' as const),
					};
				}),
			}),
			probeOccupationFn: async (_p, removePcis) =>
				removePcis.map((pci) => ({
					pci,
					ifname: 'GigabitEthernet 0/8/0',
					in_use: true,
					managed_by_controller: true,
					subinterfaces: ['GigabitEthernet 0/8/0.100'],
					reasons: ['VRF 绑定 (vrf 10001)'],
				})),
			clearClishFn: async (_p, pcis) => {
				clearedPcis.push(pcis);
			},
			prepareOsLinksFn: () => {},
			stopVbrasFn: () => ({ ok: true, changed: true, message: 'stopped' }),
			rebindPcisFn: async ({ pcis }) => {
				reboundPcis.push(pcis);
				return { ok: pcis, failed: [] };
			},
			ipLinkSetFn: () => {},
			restartVbrasFn: async () => {
				afterRestartMounted = true;
				return { ok: true, frr_ok: true };
			},
			suppressIpsFn: async (p) => {
				suppressedCalls.push({ pcis: p.pcis, allVsw: p.allVsw });
			},
			applyCleanClishFn: async () => ({ ok: true, output: '' }),
			buildSnapshotFn: async ({ attachPci }) => ({ roles: [], ts: 0, attachPci }) as any,
			pokeMonitoringFn: () => {
				poked += 1;
				return true;
			},
		},
	});
	assert(applied.ok === true, `forceCleanInUse=true 应成功，实际=${applied.error}`);
	assert(clearedPcis.length === 1 && clearedPcis[0]![0] === '0000:00:08.0', '仅应清理待移除口 08.0，不得碰 keep 口 07.0');
	assert(reboundPcis.length === 1 && reboundPcis[0]![0] === '0000:00:08.0', '移出口 08.0 应退回 OS');
	assert(
		suppressedCalls.length === 1 &&
			suppressedCalls[0]!.allVsw === false &&
			suppressedCalls[0]!.pcis.length === 1 &&
			suppressedCalls[0]!.pcis[0] === '0000:00:0a.0',
		'重启后仅应抑制新增口 0a.0（allVsw=false），严禁误清 07.0',
	);
	assert(poked === 1, '变更完成后应调用 pokeMonitoringAgent() 触发 VR3 刷新');

	const saved = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8'));
	assert(
		!('wan_pci' in saved) && !('lan_pci' in saved) && !('init_mode' in saved) && !('extra_lans' in saved),
		'state.json 必须清除废弃字段',
	);
	assert(saved.nat_out_ifname === null, '移除 NAT 出接口 0/8/0 时应清空 nat_out_ifname');
	assert(
		Array.isArray(saved.os_nic_attach_pci) &&
			saved.os_nic_attach_pci.includes('0000:00:07.0') &&
			saved.os_nic_attach_pci.includes('0000:00:0a.0'),
		'state.os_nic_attach_pci 应更新为目标池',
	);
	const dpdkAfter3 = fs.readFileSync(paths.vbrasStartupConf!, 'utf8');
	assert(
		dpdkAfter3.includes('dev 0000:00:07.0') &&
			dpdkAfter3.includes('dev 0000:00:0a.0') &&
			!dpdkAfter3.includes('dev 0000:00:08.0'),
		`/etc/vbras/startup.conf 应精确同步为 07.0+0a.0，实际:\n${dpdkAfter3}`,
	);

	// 4. 允许释放至空池 []
	const emptyPool = await runNicPoolApply({
		paths,
		targetPcis: [],
		forceCleanInUse: true,
		mgmtProbeDeps: makeRouteDeps(),
		deps: {
			listPciNics: () => baseNics,
			readPciDriver: (pci) => (pci === '0000:00:07.0' ? 'vfio-pci' : 'virtio-pci'),
			probeVppBoundFn: async (_p, pcis) => ({
				probes: pcis.map((pci) => ({
					pci,
					bound: pci === '0000:00:07.0',
					in_dataplane: pci === '0000:00:07.0',
					os_resident: pci !== '0000:00:07.0',
					driver: pci === '0000:00:07.0' ? 'vfio-pci' : 'virtio-pci',
					reason: pci === '0000:00:07.0' ? ('hardware' as const) : ('unbound' as const),
				})),
			}),
			probeOccupationFn: async () => [],
			clearClishFn: async () => {},
			stopVbrasFn: () => ({ ok: true, changed: true, message: 'stopped' }),
			rebindPcisFn: async ({ pcis }) => ({ ok: pcis, failed: [] }),
			ipLinkSetFn: () => {},
			restartVbrasFn: async () => ({ ok: true, frr_ok: true }),
			buildSnapshotFn: async () => ({ roles: [], ts: 0 }) as any,
			pokeMonitoringFn: () => true,
		},
	});
	assert(emptyPool.ok && emptyPool.attach_pci.length === 0, '业务口池允许释放至空池 []');
	assert(fs.readFileSync(paths.vbrasStartupConf!, 'utf8').includes('no-pci'), '空池应写入 no-pci');

	// 4b. 重启后仍未进 VPP 必须判定失败并自动回滚登记状态与 /etc/vbras/startup.conf
	const rollbackRes = await runNicPoolApply({
		paths,
		targetPcis: ['0000:00:0a.0'],
		forceCleanInUse: true,
		mgmtProbeDeps: makeRouteDeps(),
		deps: {
			listPciNics: () => baseNics,
			readPciDriver: () => 'virtio-pci',
			probeVppBoundFn: async (_p, pcis) => ({
				probes: pcis.map((pci) => ({
					pci,
					bound: false,
					in_dataplane: false,
					os_resident: true,
					driver: 'virtio-pci',
					reason: 'unbound' as const,
				})),
			}),
			probeOccupationFn: async () => [],
			prepareOsLinksFn: () => {},
			restartVbrasFn: async () => ({ ok: true, frr_ok: true }),
			suppressIpsFn: async () => {},
			applyCleanClishFn: async () => ({ ok: true, output: '' }),
			buildSnapshotFn: async ({ attachPci }) => ({ roles: [], ts: 0, attachPci }) as any,
			pokeMonitoringFn: () => true,
		},
	});
	assert(!rollbackRes.ok, '重启后未进 VPP 必须返回 ok=false，严禁假成功');
	const afterRbState = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8'));
	assert(
		Array.isArray(afterRbState.os_nic_attach_pci) && afterRbState.os_nic_attach_pci.length === 0,
		'回滚后 state.os_nic_attach_pci 不应保留失败口',
	);
	assert(
		fs.readFileSync(paths.vbrasStartupConf!, 'utf8').includes('no-pci'),
		'回滚后 /etc/vbras/startup.conf 应恢复 no-pci',
	);

	// 5. 出厂恢复保护双管理口并清空业务口池与管理口绑定
	const frRes = await runFactoryReset({
		paths,
		confirm: FACTORY_RESET_CONFIRM,
		returnToOs: true,
		mgmtProbeDeps: makeRouteDeps(),
		deps: {
			listPciNics: () => baseNics,
			stopVbras: () => ({ ok: true, changed: true, message: 'stopped' }),
			startVbras: () => ({ ok: true, changed: true, message: 'started' }),
			waitForVbrasCliSock: async () => true,
			runVbrasCli: async () => 'vbras mock',
			ensureFrrActive: async () => ({ ok: true, recovered: false }),
			resetFrrFactoryBaseline: () => ({ ok: true }),
			resetFactoryDeviceIdentity: () => ({ identityWritten: true, finishCleared: true, cacheCleared: true }),
			rebindPcisToOs: async ({ pcis }) => {
				assert(!pcis.includes('0000:00:03.0') && !pcis.includes('0000:00:09.0'), '出厂 rebind 必须保护双管理口');
				return { ok: pcis, failed: [] };
			},
			flushOsInterfaceAddresses: () => {},
			ipLinkSet: () => {},
			buildNicRolesSnapshot: async ({ attachPci }) => ({ roles: [], ts: 0, attachPci }) as any,
			applyAgentCacheClear: () => true,
			sleepMs: async () => {},
		},
	});
	assert(frRes.ok === true, `出厂 mock 应成功，实际 error=${frRes.error}`);
	const afterFr = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8'));
	assert(afterFr.mgmt_pci === null && afterFr.control_plane_pci === null && afterFr.nat_out_ifname === null, '出厂后应清空管理口与 nat_out_ifname');

	// 6. writeVbrasCliStartupConfig 双口保护
	fs.writeFileSync(paths.vbrasCliStartupConf, '!\n', 'utf8');
	const st = writeVbrasCliStartupConfig({
		paths,
		pciNics: baseNics,
		attachPci: ['0000:00:03.0', '0000:00:07.0', '0000:00:08.0', '0000:00:09.0'],
		protectedMgmtPcis: ['0000:00:03.0', '0000:00:09.0'],
		merge: true,
	});
	assert(
		!st.content.includes('0/3/0') && !st.content.includes('0/9/0') && st.content.includes('0/7/0') && st.content.includes('0/8/0'),
		'writeVbrasCliStartupConfig 必须排除受保护双管理口',
	);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('nicAttachLifecycle.selftest: ok');
