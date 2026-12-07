/**
 * SDNC 后端北向调用鉴权中间件（挂载于 `/api/north/v1/*`）：
 * - 未配置 `SDNC_NORTH_API_KEY` 时放行并注入 `sdnc-north` 身份（开箱兼容无预置密钥环境，同时浏览器 `/api/*` 仍由 `ssoAuthMiddleware` 强制登录）；
 * - 已配置 `SDNC_NORTH_API_KEY` 时严格校验请求头 `X-SDNC-North-Key`，缺失或不匹配返回 401。
 */
import crypto from 'node:crypto';
import type { NextFunction, Response } from 'express';
import type { AuthedRequest } from './sso.js';

export type NorthAuthOptions = {
	getNorthKey?: () => string;
};

const defaultGetNorthKey = (): string => process.env.SDNC_NORTH_API_KEY?.trim() ?? '';

function timingSafeKeyMatch(actual: string, expected: string): boolean {
	const a = Buffer.from(actual, 'utf8');
	const b = Buffer.from(expected, 'utf8');
	if (a.length !== b.length) return false;
	return crypto.timingSafeEqual(a, b);
}

export function createNorthApiAuthMiddleware(opts?: NorthAuthOptions) {
	const getNorthKey = opts?.getNorthKey ?? defaultGetNorthKey;

	return function northApiAuthMiddleware(
		req: AuthedRequest,
		res: Response,
		next: NextFunction,
	) {
		const expected = String(getNorthKey() ?? '').trim();
		if (expected) {
			const raw = req.headers['x-sdnc-north-key'];
			const actual = (Array.isArray(raw) ? raw[0] : String(raw ?? '')).trim();
			if (!actual || !timingSafeKeyMatch(actual, expected)) {
				return res.status(401).json({
					error: '北向鉴权失败：缺少或无效的 X-SDNC-North-Key',
				});
			}
		}

		req.auth = {
			sub: 'sdnc-north',
			name: 'SDNC North',
			raw: {},
		};
		return next();
	};
}

export const northApiAuthMiddleware = createNorthApiAuthMiddleware();
