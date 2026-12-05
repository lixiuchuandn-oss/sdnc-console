/**
 * 手工回归：npx tsx src/routes/publicRegistrationRoutes.selftest.ts
 */
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
	createPublicRegistrationRouter,
	type PublicRegistrationDeps,
} from './publicRegistrationRoutes.js';
import type { Paths } from '../vrwizard.js';

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

async function withServer(
	deps: Partial<PublicRegistrationDeps>,
	fn: (baseUrl: string) => Promise<void>,
) {
	const app = express();
	app.use(express.json());
	app.use('/api/public/registration', createPublicRegistrationRouter(deps));
	const server = http.createServer(app);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const port = (server.address() as AddressInfo).port;
	try {
		await fn(`http://127.0.0.1:${port}/api/public/registration`);
	} finally {
		server.closeAllConnections?.();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

const dummyPaths = (dir: string): Paths =>
	({
		registerVrConf: path.join(dir, 'registervr.conf'),
	}) as unknown as Paths;

async function main() {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paas-pub-reg-'));
	try {
		// 1. 401 北向密钥校验
		await withServer(
			{
				getNorthKey: () => 'secret-123',
				getPaths: () => dummyPaths(tmpDir),
				readRegisterVrIdentity: () => ({ uuid: 'u1', name: 'vr-1' }),
				isAgentRegistrationOnline: () => true,
			},
			async (base) => {
				const r1 = await fetch(`${base}/identity-status`);
				assert(r1.status === 401, '缺密钥 GET /identity-status 应 401');
				const r2 = await fetch(`${base}/reset-identity`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json', 'x-sdnc-north-key': 'wrong' },
					body: JSON.stringify({ uuid: 'u1' }),
				});
				assert(r2.status === 401, '错密钥 POST /reset-identity 应 401');
			},
		);

		// 2. GET /identity-status 正常返回本机 uuid / name / registration_status
		await withServer(
			{
				getNorthKey: () => 'secret-123',
				getPaths: () => dummyPaths(tmpDir),
				readRegisterVrIdentity: () => ({ uuid: 'uuid-live', name: 'vr-CE1' }),
				isAgentRegistrationOnline: () => true,
			},
			async (base) => {
				const res = await fetch(`${base}/identity-status`, {
					headers: { 'x-sdnc-north-key': 'secret-123' },
				});
				assert(res.status === 200, 'GET /identity-status 应 200');
				const json = (await res.json()) as Record<string, unknown>;
				assert(json.ok === true, 'ok 应为 true');
				assert(json.uuid === 'uuid-live', 'uuid 应匹配');
				assert(json.name === 'vr-CE1', 'name 应匹配');
				assert(json.registration_status === 'ONLINE', 'registration_status 应为 ONLINE');
			},
		);

		// 3. POST /reset-identity uuid 匹配：先写空再清 finish，不触发 kickManagementIpReport
		let resetCalled = 0;
		let onlineNow = true;
		await withServer(
			{
				getNorthKey: () => '',
				getPaths: () => dummyPaths(tmpDir),
				readRegisterVrIdentity: () => ({ uuid: 'uuid-1', name: 'vr-1' }),
				isAgentRegistrationOnline: () => onlineNow,
				resetFactoryDeviceIdentity: (_paths, logs) => {
					resetCalled += 1;
					onlineNow = false;
					logs.push('cleared');
					return { identityWritten: true, finishCleared: true, cacheCleared: true };
				},
			},
			async (base) => {
				const res = await fetch(`${base}/reset-identity`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ uuid: 'uuid-1' }),
				});
				assert(res.status === 200, 'uuid 匹配应 200');
				const json = (await res.json()) as Record<string, unknown>;
				assert(resetCalled === 1, '应调用 resetFactoryDeviceIdentity');
				assert(json.ok === true && json.identity_cleared === true, 'identity_cleared 应为 true');
				assert(json.finish_cleared === true && json.cache_cleared === true, 'finish/cache 应清除');
				assert(json.registration_status === 'OFFLINE', '清除后状态应为 OFFLINE');
			},
		);

		// 4. POST /reset-identity uuid 不一致返回 409，不调用 resetFactoryDeviceIdentity
		let mismatchResetCalled = 0;
		await withServer(
			{
				getNorthKey: () => '',
				getPaths: () => dummyPaths(tmpDir),
				readRegisterVrIdentity: () => ({ uuid: 'uuid-new', name: 'vr-1' }),
				isAgentRegistrationOnline: () => true,
				resetFactoryDeviceIdentity: () => {
					mismatchResetCalled += 1;
					return { identityWritten: true, finishCleared: true, cacheCleared: true };
				},
			},
			async (base) => {
				const res = await fetch(`${base}/reset-identity`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ uuid: 'uuid-old' }),
				});
				assert(res.status === 409, 'uuid 不一致应 409');
				assert(mismatchResetCalled === 0, '409 时不得调用 resetFactoryDeviceIdentity');
			},
		);

		// 5. 写空模板失败时返回 500 且 finishCleared=false
		await withServer(
			{
				getNorthKey: () => '',
				getPaths: () => dummyPaths(tmpDir),
				readRegisterVrIdentity: () => ({ uuid: 'uuid-1', name: 'vr-1' }),
				isAgentRegistrationOnline: () => true,
				resetFactoryDeviceIdentity: () => ({
					identityWritten: false,
					finishCleared: false,
					cacheCleared: false,
					error: 'disk read-only',
				}),
			},
			async (base) => {
				const res = await fetch(`${base}/reset-identity`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ uuid: 'uuid-1' }),
				});
				assert(res.status === 500, '写空模板失败应 500');
				const json = (await res.json()) as Record<string, unknown>;
				assert(json.ok === false && json.finish_cleared === false, '失败时不得清 finish');
			},
		);

		// 6. 源码断言：路由文件禁止引入或调用 kickManagementIpReport
		const src = fs.readFileSync(
			path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'publicRegistrationRoutes.ts'),
			'utf8',
		);
		assert(!/kickManagementIpReport/.test(src), 'publicRegistrationRoutes 不得调用 kickManagementIpReport');

		console.log('publicRegistrationRoutes.selftest.ts: all checks passed');
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
