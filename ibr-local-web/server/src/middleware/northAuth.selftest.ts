/**
 * 手工回归：npx tsx src/middleware/northAuth.selftest.ts
 */
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createNorthApiAuthMiddleware } from './northAuth.js';
import { ssoAuthMiddleware, type AuthedRequest } from './sso.js';

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

async function withServer(
	northKey: string,
	fn: (baseUrl: string) => Promise<void>,
) {
	const app = express();
	const router = express.Router();
	router.get('/forwarding/bgp/summary', (req: AuthedRequest, res) => {
		res.json({ ok: true, sub: req.auth?.sub ?? null });
	});
	router.get('/status', (req: AuthedRequest, res) => {
		res.json({ ok: true, sub: req.auth?.sub ?? null });
	});

	app.use(
		'/api/north/v1',
		createNorthApiAuthMiddleware({ getNorthKey: () => northKey }),
		router,
		(_req, res) => {
			res.status(404).json({ error: 'Not Found' });
		},
	);
	app.use('/api', ssoAuthMiddleware, router);

	const server = http.createServer(app);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const port = (server.address() as AddressInfo).port;
	try {
		await fn(`http://127.0.0.1:${port}`);
	} finally {
		server.closeAllConnections?.();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

async function main() {
	const prevEnv = process.env.NODE_ENV;
	process.env.NODE_ENV = 'production';
	try {
		// 1. 未配置 SDNC_NORTH_API_KEY：北向 /api/north/v1 放行，浏览器 /api/* 生产仍 401
		await withServer('', async (base) => {
			const r1 = await fetch(`${base}/api/north/v1/forwarding/bgp/summary`);
			assert(r1.status === 200, `未配密钥时 /api/north/v1 应 200，实际 ${r1.status}`);
			const b1 = (await r1.json()) as { sub?: string };
			assert(b1.sub === 'sdnc-north', `未配密钥应注入 sdnc-north，实际 ${b1.sub}`);

			const r2 = await fetch(`${base}/api/status`);
			assert(r2.status === 401, `浏览器 /api/status 无 Bearer 应 401，实际 ${r2.status}`);

			const r404 = await fetch(`${base}/api/north/v1/not-found`);
			assert(r404.status === 404, `未知北向子路径应 404 不穿透 ssoAuthMiddleware，实际 ${r404.status}`);
		});

		// 2. 已配置 SDNC_NORTH_API_KEY：缺/错密钥 401，正确密钥 200
		await withServer('north-secret-123', async (base) => {
			const missing = await fetch(`${base}/api/north/v1/forwarding/bgp/summary`);
			assert(missing.status === 401, `缺密钥应 401，实际 ${missing.status}`);

			const wrong = await fetch(`${base}/api/north/v1/forwarding/bgp/summary`, {
				headers: { 'X-SDNC-North-Key': 'wrong-key' },
			});
			assert(wrong.status === 401, `错密钥应 401，实际 ${wrong.status}`);

			const ok = await fetch(`${base}/api/north/v1/forwarding/bgp/summary`, {
				headers: { 'X-SDNC-North-Key': 'north-secret-123' },
			});
			assert(ok.status === 200, `正确密钥应 200，实际 ${ok.status}`);
		});
	} finally {
		process.env.NODE_ENV = prevEnv;
	}

	console.log('northAuth.selftest.ts: all checks passed');
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
