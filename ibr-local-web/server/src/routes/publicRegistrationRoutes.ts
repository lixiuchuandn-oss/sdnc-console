import express from 'express';
import { readRegisterVrIdentity } from '../lib/registerVrIdentity.js';
import { isAgentRegistrationOnline } from '../services/forwarding/forwardingExtended.js';
import {
	resetFactoryDeviceIdentity,
	type FactoryIdentityResetResult,
} from '../services/network/nicAttachLifecycle.js';
import { getPaths, type Paths } from '../vrwizard.js';

export type PublicRegistrationDeps = {
	getPaths: () => Paths;
	readRegisterVrIdentity: (paths: Paths) => { uuid: string; name?: string };
	isAgentRegistrationOnline: (paths: Paths) => boolean;
	resetFactoryDeviceIdentity: (paths: Paths, logs: string[]) => FactoryIdentityResetResult;
	getNorthKey?: () => string;
};

const defaultDeps: PublicRegistrationDeps = {
	getPaths,
	readRegisterVrIdentity,
	isAgentRegistrationOnline,
	resetFactoryDeviceIdentity,
	getNorthKey: () => process.env.SDNC_NORTH_API_KEY?.trim() ?? '',
};

function northKeyAccepted(req: express.Request, getNorthKey: () => string): boolean {
	const expected = getNorthKey().trim();
	if (!expected) return true;
	return String(req.headers['x-sdnc-north-key'] ?? '').trim() === expected;
}

/**
 * SDN Console 对设备注册身份的公开北向接口（`/api/public/registration`）：
 * - `GET /identity-status`：只读核验本机 `registervr.conf` 中的 `uuid` 与注册态（供失联摘除快速通道）；
 * - `POST /reset-identity`（及兼容旧路径 `POST /clear-finish`）：常规删除联动清空设备身份。
 *   先写空 `registervr.conf` 再清 `.registration_finish` 与 agent 缓存并 poke，绝不向控制器补报管理 IP。
 */
export function createPublicRegistrationRouter(customDeps?: Partial<PublicRegistrationDeps>) {
	const deps: PublicRegistrationDeps = { ...defaultDeps, ...customDeps };
	const getNorthKey = deps.getNorthKey ?? defaultDeps.getNorthKey!;
	const r = express.Router();

	r.get('/identity-status', (req, res) => {
		if (!northKeyAccepted(req, getNorthKey)) {
			res.status(401).json({ ok: false, error: '北向密钥不匹配' });
			return;
		}
		try {
			const paths = deps.getPaths();
			const identity = deps.readRegisterVrIdentity(paths);
			const online = deps.isAgentRegistrationOnline(paths);
			res.json({
				ok: true,
				uuid: String(identity?.uuid ?? '').trim(),
				name: String(identity?.name ?? '').trim(),
				registration_status: online ? 'ONLINE' : 'OFFLINE',
			});
		} catch (e) {
			res.status(500).json({
				ok: false,
				error: e instanceof Error ? e.message : '读取设备注册身份失败',
			});
		}
	});

	const handleResetIdentity: express.RequestHandler = (req, res) => {
		if (!northKeyAccepted(req, getNorthKey)) {
			res.status(401).json({ ok: false, error: '北向密钥不匹配' });
			return;
		}
		const uuid = String(req.body?.uuid ?? '').trim();
		if (!uuid) {
			res.status(400).json({ ok: false, error: '缺少 uuid' });
			return;
		}
		const paths = deps.getPaths();
		const local = String(deps.readRegisterVrIdentity(paths)?.uuid ?? '').trim();
		if (!local || local !== uuid) {
			res.status(409).json({
				ok: false,
				error: 'uuid 与本机 registervr.conf 不一致，未清除设备身份',
			});
			return;
		}
		const logs: string[] = [];
		const reset = deps.resetFactoryDeviceIdentity(paths, logs);
		if (!reset.identityWritten) {
			res.status(500).json({
				ok: false,
				error: reset.error || '清空设备身份失败',
				identity_cleared: false,
				finish_cleared: reset.finishCleared,
				cache_cleared: reset.cacheCleared,
				cleared: reset.finishCleared,
				logs,
			});
			return;
		}
		const online = deps.isAgentRegistrationOnline(paths);
		res.json({
			ok: true,
			identity_cleared: true,
			finish_cleared: reset.finishCleared,
			cache_cleared: reset.cacheCleared,
			cleared: reset.finishCleared,
			registration_status: online ? 'ONLINE' : 'OFFLINE',
			logs,
		});
	};

	r.post('/reset-identity', handleResetIdentity);
	r.post('/clear-finish', handleResetIdentity);

	return r;
}
