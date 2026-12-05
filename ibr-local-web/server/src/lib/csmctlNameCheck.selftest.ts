/**
 * 手工回归：npx tsx src/lib/csmctlNameCheck.selftest.ts
 */
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
	buildCsmctlAuthHeaders,
	checkVrNameWithCsmctl,
	parseRegisterVrIdentityText,
} from './csmctlNameCheck.js';
import { createConfigSysRouter } from '../routes/api/configSysRoutes.js';
import type { Paths } from '../vrwizard.js';

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

function verifyCsmctlSignature(req: express.Request, secretKey = 'Cloudmap#123'): boolean {
	const tonce = String(req.headers.tonce ?? '').trim();
	const auth = String(req.headers.authorization ?? '').trim();
	if (!tonce || !auth) return false;
	const decoded = Buffer.from(auth, 'base64').toString('utf8');
	const colon = decoded.indexOf(':');
	if (colon <= 0) return false;
	const ak = decoded.slice(0, colon);
	const sig = decoded.slice(colon + 1);
	const qIdx = req.originalUrl.indexOf('?');
	const queryString = qIdx >= 0 ? req.originalUrl.slice(qIdx + 1) : '';
	const signStr = `${req.method.toUpperCase()}|${req.path}|${tonce}|${ak}|${queryString}|`;
	const expected = crypto.createHmac('sha256', secretKey).update(signStr, 'utf8').digest('hex');
	return expected === sig;
}

async function withMockCsmctl(
	handler: (req: express.Request, res: express.Response) => void,
	fn: (address: string) => Promise<void>,
) {
	const app = express();
	app.get('/V2/vrcontrol/VR1/check-name', (req, res) => {
		if (!verifyCsmctlSignature(req)) {
			res.status(200).json({ code: 10005, msg: '签名校验失败' });
			return;
		}
		handler(req, res);
	});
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

async function withPaasRouter(
	paths: Paths,
	fn: (baseUrl: string) => Promise<void>,
) {
	const app = express();
	app.use(express.json());
	app.use(
		'/api',
		createConfigSysRouter({
			getPaths: () => paths,
			kickManagementIpReport: () => undefined,
		}),
	);
	const server = http.createServer(app);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const port = (server.address() as AddressInfo).port;
	try {
		await fn(`http://127.0.0.1:${port}/api`);
	} finally {
		server.closeAllConnections?.();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

function makeTempPaths(root: string): Paths {
	const vrconfDir = path.join(root, 'usr', 'local', 'src', 'vrconf');
	const agentDir = path.join(root, 'rhos', 'etc', 'agent');
	const stateDir = path.join(root, 'var', 'lib', 'vrwizard');
	fs.mkdirSync(vrconfDir, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(stateDir, { recursive: true });
	return {
		base: root,
		stateFile: path.join(stateDir, 'state.json'),
		nicRolesConf: path.join(vrconfDir, 'nic_roles.conf'),
		registerVrConf: path.join(vrconfDir, 'registervr.conf'),
		vrcontrolConf: path.join(vrconfDir, 'vrcontrol.conf'),
		vbrasCliSock: path.join(root, 'run', 'vbras', 'cli.sock'),
		vbrasCliStartupConf: path.join(root, 'rhos', 'etc', 'cli', 'startup-config'),
	};
}

async function main() {
	// 1. parseRegisterVrIdentityText 兼容 JSON 与 key=value
	assert(
		parseRegisterVrIdentityText('{"name":" vr-ce1 ","uuid":" u1 "}').name === 'vr-ce1',
		'JSON 解析 name 失败',
	);
	const kvParsed = parseRegisterVrIdentityText('uuid=u2\nname="vr-pe2"\n');
	assert(kvParsed.name === 'vr-pe2' && kvParsed.uuid === 'u2', 'KV 解析失败');

	// 2. buildCsmctlAuthHeaders 生成可解码的 ak:hex
	const headers = buildCsmctlAuthHeaders({
		method: 'GET',
		path: '/V2/vrcontrol/VR1/check-name',
		queryString: 'name=vr-ce1&uuid=u1',
		tonce: '1700000000000000',
	});
	assert(headers.tonce === '1700000000000000', 'tonce 应透传');
	assert(Buffer.from(headers.Authorization, 'base64').toString('utf8').startsWith('Cloudmap#123:'), 'Auth 格式应含 ak:');

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paas-name-check-'));
	try {
		const paths = makeTempPaths(tmpDir);

		// 3. 未配置 csmctl 地址 → skipped
		const skipped = await checkVrNameWithCsmctl({ paths, name: 'vr-ce1' });
		assert(skipped.status === 'skipped', '未配置地址应 skipped');

		// 4. 真实 HTTP + HMAC 验签：available / conflict / unreachable
		await withMockCsmctl(
			(req, res) => {
				const name = decodeURIComponent(String(req.query.name ?? '')).trim();
				if (name === 'vr-dup' || name === "vr'测试 01") {
					res.json({
						code: 200,
						data: { available: false, conflictUuid: 'uuid-999', conflictHealthStatus: 'OFFLINE' },
					});
					return;
				}
				res.json({ code: 200, data: { available: true } });
			},
			async (address) => {
				fs.writeFileSync(paths.vrcontrolConf, JSON.stringify({ sdnc_csmctl_address: address }));

				const okRes = await checkVrNameWithCsmctl({ paths, name: 'vr-ok', uuid: 'u1' });
				assert(okRes.status === 'available', 'available 应放行');

				const conflictRes = await checkVrNameWithCsmctl({ paths, name: 'vr-dup', uuid: 'u1' });
				assert(
					conflictRes.status === 'conflict' && conflictRes.conflictUuid === 'uuid-999',
					'conflict 应返回占用方 uuid',
				);

				const specialConflict = await checkVrNameWithCsmctl({ paths, name: "vr'测试 01", uuid: 'u1' });
				assert(
					specialConflict.status === 'conflict' && specialConflict.conflictUuid === 'uuid-999',
					'含单引号/空格/中文的名称应保持签名一致并识别冲突',
				);

				// 5. POST /sys/register 冲突返回 409 且不写盘、不清 finish
				const originalConf = JSON.stringify({
					uuid: 'u-orig',
					name: 'vr-orig',
					vm_id: 'vm-orig',
					mac: '02:11:22:33:44:55',
					type: 'VR',
					version: 'V1.0',
				});
				fs.writeFileSync(paths.registerVrConf, originalConf);
				const finishFile = path.join(tmpDir, 'rhos', 'etc', 'agent', '.registration_finish');
				fs.writeFileSync(finishFile, 'ok');

				await withPaasRouter(paths, async (base) => {
					const r1 = await fetch(`${base}/sys/register`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({
							identity: {
								uuid: 'u-orig',
								name: 'vr-dup',
								vm_id: 'vm-orig',
								mac: '02:11:22:33:44:55',
								type: 'VR',
								version: 'V1.0',
							},
						}),
					});
					assert(r1.status === 409, '结构化保存重名应返回 409');
					const j1 = (await r1.json()) as Record<string, unknown>;
					assert(j1.conflict_uuid === 'uuid-999', '409 响应应含 conflict_uuid');
					assert(fs.readFileSync(paths.registerVrConf, 'utf8') === originalConf, '409 不得改写 registervr.conf');
					assert(fs.existsSync(finishFile), '409 不得删除 .registration_finish');

					const r2 = await fetch(`${base}/sys/register`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({
							content: JSON.stringify({ uuid: 'u-orig', name: 'vr-dup', mac: '02:11:22:33:44:55' }),
						}),
					});
					assert(r2.status === 409, '整文件抽屉保存重名应返回 409');
					assert(fs.readFileSync(paths.registerVrConf, 'utf8') === originalConf, '整文件 409 不得写盘');
				});
			},
		);

		// 6. CSMCTL 不可达（无监听端口）→ unreachable，保存仍成功但附带 name_check_warning
		fs.writeFileSync(paths.vrcontrolConf, JSON.stringify({ sdnc_csmctl_address: 'http://127.0.0.1:1' }));
		const unreachRes = await checkVrNameWithCsmctl({ paths, name: 'vr-offline-save', timeoutMs: 500 });
		assert(unreachRes.status === 'unreachable', '不可达应返回 unreachable');

		await withPaasRouter(paths, async (base) => {
			const r3 = await fetch(`${base}/sys/register`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					identity: {
						uuid: 'u-orig',
						name: 'vr-offline-ok',
						vm_id: 'vm-orig',
						mac: '02:11:22:33:44:55',
						type: 'VR',
						version: 'V1.0',
					},
				}),
			});
			assert(r3.status === 200, 'CSMCTL 不可达时不应阻断本地预配置');
			const j3 = (await r3.json()) as Record<string, unknown>;
			assert(typeof j3.name_check_warning === 'string' && j3.name_check_warning.length > 0, '应返回 name_check_warning');
			assert(fs.readFileSync(paths.registerVrConf, 'utf8').includes('vr-offline-ok'), '应已写入新名称');
		});

		console.log('csmctlNameCheck.selftest.ts: all checks passed');
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
