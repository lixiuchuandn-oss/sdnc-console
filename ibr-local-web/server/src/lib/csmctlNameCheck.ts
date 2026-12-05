/**
 * 保存设备身份前调用 CSMCTL `/V2/vrcontrol/VR1/check-name` 预检重名。
 * 签名格式对齐 csm-controller `Interceptor.java`：
 *   `${method}|${requestURI}|${tonce}|${accessKey}|${queryString}|${md5(body)}`
 */
import crypto from 'node:crypto';
import { URL } from 'node:url';
import type { Paths } from '../vrwizard.js';
import { httpRequestJson, type HttpJsonResult } from './httpsInsecure.js';
import { readSdncCsmctlAddress } from './sdncServiceConfig.js';

const DEFAULT_ACCESS_KEY = 'Cloudmap#123';
const DEFAULT_SECRET_KEY = 'Cloudmap#123';
const DEFAULT_TIMEOUT_MS = 3000;
const CHECK_NAME_PATH = '/V2/vrcontrol/VR1/check-name';

export type CsmctlNameCheckResult =
	| { status: 'available' }
	| { status: 'skipped' }
	| {
			status: 'conflict';
			conflictUuid: string;
			conflictName?: string;
			conflictHealthStatus?: string;
			message: string;
	  }
	| {
			status: 'unreachable';
			warning: string;
	  };

export function buildCsmctlAuthHeaders(params: {
	method: string;
	path: string;
	queryString?: string;
	body?: string;
	accessKey?: string;
	secretKey?: string;
	tonce?: string;
}): { Authorization: string; tonce: string } {
	const method = params.method.toUpperCase();
	const accessKey = (params.accessKey ?? process.env.CSMCTL_ACCESS_KEY ?? DEFAULT_ACCESS_KEY).trim();
	const secretKey = (params.secretKey ?? process.env.CSMCTL_SECRET_KEY ?? DEFAULT_SECRET_KEY).trim();
	const tonce = params.tonce ?? String(Date.now() * 1000);
	const queryString = params.queryString ?? '';
	const bodyMd5 =
		params.body != null && params.body !== ''
			? crypto.createHash('md5').update(params.body, 'utf8').digest('hex')
			: '';

	const signStr = `${method}|${params.path}|${tonce}|${accessKey}|${queryString}|${bodyMd5}`;
	const sha256Hex = crypto.createHmac('sha256', secretKey).update(signStr, 'utf8').digest('hex');
	const authorization = Buffer.from(`${accessKey}:${sha256Hex}`, 'utf8').toString('base64');
	return { Authorization: authorization, tonce };
}

/** 从 registervr.conf 文本（JSON 对象或 key=value 行）提取 name 与 uuid */
export function parseRegisterVrIdentityText(content: string): { name: string; uuid: string } {
	const t = String(content ?? '').trim();
	if (t.startsWith('{') && t.endsWith('}')) {
		try {
			const obj = JSON.parse(t) as Record<string, unknown>;
			if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
				return {
					name: String(obj.name ?? '').trim(),
					uuid: String(obj.uuid ?? '').trim(),
				};
			}
		} catch {
			/* 回退行解析 */
		}
	}
	let name = '';
	let uuid = '';
	for (const line of String(content ?? '').split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;
		const idx = trimmed.indexOf('=');
		if (idx <= 0) continue;
		const k = trimmed.slice(0, idx).trim();
		const v = trimmed.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
		if (k === 'name') name = v;
		else if (k === 'uuid') uuid = v;
	}
	return { name, uuid };
}

function buildCsmctlBaseUrl(address: string): string {
	const raw = address.trim().replace(/\/+$/, '');
	if (/^https?:\/\//i.test(raw)) return raw;
	return `https://${raw}`;
}

export async function checkVrNameWithCsmctl(params: {
	paths: Paths;
	name: string;
	uuid?: string;
	timeoutMs?: number;
	requestJson?: (
		urlStr: string,
		method: string,
		headers: Record<string, string>,
		body?: string,
		insecureTls?: boolean,
		timeoutMs?: number,
	) => Promise<HttpJsonResult>;
}): Promise<CsmctlNameCheckResult> {
	const trimmedName = String(params.name ?? '').trim();
	if (!trimmedName) return { status: 'skipped' };

	const address = readSdncCsmctlAddress(params.paths);
	if (!address) return { status: 'skipped' };

	const queryParts = [`name=${encodeURIComponent(trimmedName)}`];
	const trimmedUuid = String(params.uuid ?? '').trim();
	if (trimmedUuid) {
		queryParts.push(`uuid=${encodeURIComponent(trimmedUuid)}`);
	}
	const queryString = queryParts.join('&');
	const baseUrl = buildCsmctlBaseUrl(address);
	const parsedUrl = new URL(`${baseUrl}${CHECK_NAME_PATH}?${queryString}`);
	const wireQueryString = parsedUrl.search.slice(1);
	const urlStr = parsedUrl.toString();
	const authHeaders = buildCsmctlAuthHeaders({
		method: 'GET',
		path: CHECK_NAME_PATH,
		queryString: wireQueryString,
	});
	const requestJson = params.requestJson ?? httpRequestJson;
	const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const warning = '当前无法连接控制器校验重名，已先保存至本机，将在联网注册时由控制器校验';

	try {
		const res = await requestJson(urlStr, 'GET', authHeaders, undefined, true, timeoutMs);
		if (res.status !== 200 || !res.json || typeof res.json !== 'object') {
			return { status: 'unreachable', warning };
		}
		const body = res.json as {
			code?: unknown;
			msg?: unknown;
			data?: {
				available?: unknown;
				conflictUuid?: unknown;
				conflictName?: unknown;
				conflictHealthStatus?: unknown;
			};
		};
		if (body.code !== 200 || !body.data || typeof body.data !== 'object') {
			return { status: 'unreachable', warning };
		}
		if (body.data.available === false) {
			const conflictUuid = String(body.data.conflictUuid ?? '').trim();
			const conflictName =
				typeof body.data.conflictName === 'string' ? body.data.conflictName.trim() : undefined;
			const conflictHealthStatus =
				typeof body.data.conflictHealthStatus === 'string'
					? body.data.conflictHealthStatus.trim()
					: undefined;
			const message = conflictUuid
				? `设备名称「${trimmedName}」已被实例（${conflictUuid}）占用，请更换名称或先在 SDN Console 删除旧实例`
				: String(body.msg || `设备名称「${trimmedName}」已被占用，请更换名称`);
			return {
				status: 'conflict',
				conflictUuid,
				...(conflictName ? { conflictName } : {}),
				...(conflictHealthStatus ? { conflictHealthStatus } : {}),
				message,
			};
		}
		if (body.data.available === true) {
			return { status: 'available' };
		}
		return { status: 'unreachable', warning };
	} catch {
		return { status: 'unreachable', warning };
	}
}
