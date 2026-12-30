import { Router } from 'express';
import { readFileSync } from 'node:fs';
import { kickManagementIpReport } from '../../lib/managementIpReporter.js';
import {
	applyInterfacesIpConfig,
	ensureNicRolesSnapshotFresh,
	getInterfacesIpOverview,
	resolveOsNicAttachPci,
	syncNicRolesSnapshot,
} from '../../services/network/netApply.js';
import {
	FACTORY_RESET_CONFIRM,
	POOL_SOFT_WARN_THRESHOLD,
	previewNicPoolApply,
	runFactoryReset,
	runNicPoolApply,
	VPP_HOT_ATTACH_SUPPORTED,
} from '../../services/network/nicAttachLifecycle.js';
import {
	getPaths,
	listAvailablePciNics,
	listPciNicsDetailed,
	loadState,
	readNicRolesConf,
	writeNicRolesConf,
} from '../../vrwizard.js';

export function createNicsAndApplyRouter(): Router {
	const r = Router();

	/** 统一业务口列表读取（含 .bak 控制器托管检测与逐口 DHCP 状态） */
	r.get('/interfaces/ip', async (_req, res) => {
		try {
			const paths = getPaths();
			const result = await getInterfacesIpOverview(paths);
			res.json(result);
		} catch (e) {
			res.status(500).json({ ok: false, error: (e as Error).message || '读取失败' });
		}
	});

	/** 统一业务口批量下发 IPv4 / IPv6 / 静态-DHCP 与默认路由 */
	r.post('/interfaces/ip/apply', async (req, res) => {
		try {
			const hasDefaultGw = Object.prototype.hasOwnProperty.call(req.body ?? {}, 'default_gateway');
			const result = await applyInterfacesIpConfig({
				interfaces: req.body?.interfaces,
				...(hasDefaultGw ? { default_gateway: req.body?.default_gateway ?? null } : {}),
			});
			res.json(result);
		} catch (e) {
			const msg = (e as Error).message || '配置失败';
			const code = /请先|格式错误|不在已接管|至少提交|无法解析/.test(msg) ? 400 : 500;
			res.status(code).json({ ok: false, error: msg });
		}
	});

	/** 业务网卡池对齐预览（计算 add/remove Diff、1:1 退回 OS、精确占用探测与重启需求） */
	r.post('/nics/pool/preview', async (req, res) => {
		try {
			const paths = getPaths();
			const targetPcis = Array.isArray(req.body?.target_pcis) ? req.body.target_pcis : [];
			const result = await previewNicPoolApply({
				paths,
				targetPcis,
				requestLocalAddress: req.socket?.localAddress ?? null,
			});
			if (!result.ok) {
				res.status(400).json(result);
				return;
			}
			res.json(result);
		} catch (e) {
			res.status(500).json({ ok: false, error: (e as Error).message || '预览失败' });
		}
	});

	/** 业务网卡池对齐执行（支持强警示风险确认后 force_clean_in_use 放行） */
	r.post('/nics/pool/apply', async (req, res) => {
		try {
			const paths = getPaths();
			const targetPcis = Array.isArray(req.body?.target_pcis) ? req.body.target_pcis : [];
			const forceCleanInUse =
				req.body?.force_clean_in_use === true ||
				String(req.body?.force_clean_in_use ?? '').toLowerCase() === 'true';
			const result = await runNicPoolApply({
				paths,
				targetPcis,
				forceCleanInUse,
				requestLocalAddress: req.socket?.localAddress ?? null,
			});
			if (!result.ok) {
				const isClientErr =
					result.in_use_blocked === true ||
					/受保护管理口|不存在于本机|未发现网络控制器/.test(String(result.error ?? ''));
				res.status(isClientErr ? 400 : 500).json(result);
				return;
			}
			kickManagementIpReport('nic-apply');
			res.json({
				...result,
				os_nic_attach_pci: result.attach_pci,
				nics_initialized: result.attach_pci.length > 0,
			});
		} catch (e) {
			res.status(500).json({ ok: false, error: (e as Error).message || '应用失败' });
		}
	});

	r.get('/nic_roles_conf', async (_req, res) => {
		try {
			const paths = getPaths();
			const state = loadState(paths);
			let rolesConf = readNicRolesConf(paths);
			const pciNicsDetailed = listPciNicsDetailed({ rolesConf });
			const pcis = pciNicsDetailed.length > 0 ? pciNicsDetailed.map((x) => x.pci) : listAvailablePciNics({ rolesConf });
			const attachPci = resolveOsNicAttachPci(state, rolesConf);
			const fresh = await ensureNicRolesSnapshotFresh(paths, { pcis, attachPci });
			if (fresh.rolesConf) rolesConf = fresh.rolesConf;
			const content = readFileSync(paths.nicRolesConf, 'utf8');
			res.json({ ok: true, path: paths.nicRolesConf, content });
		} catch (e) {
			res.status(500).json({ ok: false, error: (e as Error).message || '读取失败' });
		}
	});

	r.post('/nic_roles_conf', (req, res) => {
		const content = typeof req.body?.content === 'string' ? String(req.body.content) : '';
		if (!content.trim()) {
			res.status(400).json({ ok: false, error: '内容不能为空' });
			return;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(content);
		} catch (e) {
			res.status(400).json({ ok: false, error: e instanceof Error ? e.message : 'JSON 解析失败' });
			return;
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			res.status(400).json({ ok: false, error: '内容必须是 JSON 对象' });
			return;
		}
		try {
			const paths = getPaths();
			writeNicRolesConf(paths, parsed as any);
			res.json({ ok: true });
		} catch (e) {
			res.status(500).json({ ok: false, error: (e as Error).message || '保存失败' });
		}
	});

	r.post('/nics/refresh_snapshot', async (_req, res) => {
		const paths = getPaths();
		const logs: string[] = [];
		await syncNicRolesSnapshot(paths, logs);
		const fail = logs.some((l) => l.includes('网卡快照同步失败'));
		if (fail) {
			res.status(500).json({ ok: false, logs, error: logs.find((l) => l.includes('网卡快照同步失败')) ?? '快照失败' });
			return;
		}
		kickManagementIpReport('nic-apply');
		res.json({ ok: true, logs, nic_roles: readNicRolesConf(paths) });
	});

	r.get('/nics/capabilities', (_req, res) => {
		res.json({
			ok: true,
			pool_mode: true,
			pool_soft_warn_threshold: POOL_SOFT_WARN_THRESHOLD,
			vpp_hot_attach: VPP_HOT_ATTACH_SUPPORTED,
			factory_reset: true,
			factory_reset_confirm: FACTORY_RESET_CONFIRM,
			factory_clears_agent_download: true,
			factory_clears_agent_cache: true,
			conditional_vbras_restart: true,
			remove_return_to_os: true,
			factory_return_to_os: true,
		});
	});

	r.post('/nics/factory_reset', async (req, res) => {
		const paths = getPaths();
		const confirm = String(req.body?.confirm ?? '');
		const returnToOsRaw = req.body?.return_to_os;
		const returnToOs =
			returnToOsRaw === undefined || returnToOsRaw === null
				? true
				: returnToOsRaw === true || String(returnToOsRaw).toLowerCase() === 'true';
		const result = await runFactoryReset({
			paths,
			confirm,
			returnToOs,
			requestLocalAddress: req.socket?.localAddress ?? null,
		});
		if (!result.ok) {
			res.status(400).json({
				ok: false,
				error: result.error || '出厂恢复失败',
				logs: result.logs,
				agent_all_clean: false,
				vbras_restarted: result.vbras_restarted === true,
				nics_initialized: false,
				return_to_os: result.return_to_os,
				rebind_failed: result.rebind_failed,
			});
			return;
		}
		res.json({
			ok: true,
			logs: result.logs,
			agent_all_clean: false,
			vbras_restarted: result.vbras_restarted === true,
			degraded: result.degraded === true,
			nics_initialized: false,
			return_to_os: result.return_to_os,
			rebind_failed: result.rebind_failed,
		});
	});

	return r;
}
