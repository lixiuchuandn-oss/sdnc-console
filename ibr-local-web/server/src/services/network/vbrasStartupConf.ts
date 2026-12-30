/**
 * 同步 `/etc/vbras/startup.conf` 中的 `dpdk { dev <PCI> / no-pci }` 白名单，
 * 使 VPP 启动时接管的物理网卡与 `state.os_nic_attach_pci` 严格一致：
 * - targetPcis 非空：保留 `dev default { ... }` 与所有注释/参数，将顶层 `dev <BDF>` 精确同步为 targetPcis，移除 `no-pci`。
 * - targetPcis 为空：移除所有顶层 `dev <BDF>`（含多行块），写入 `no-pci`，防止 VPP 抢回已退回 OS 的无 IP 网卡。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../../vrwizard.js';
import { normalizePciId } from './nicIdentity.js';

const PCI_TOKEN = '([0-9a-fA-F]{4}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\\.[0-7])';
const DPDK_OPEN_RE = /^\s*dpdk\s*\{/;
const NO_PCI_RE = /^\s*no-pci\s*(?:#.*)?$/;
const SINGLE_DEV_PCI_RE = new RegExp(`^\\s*dev\\s+${PCI_TOKEN}\\s*(?:#.*)?$`);
const BLOCK_DEV_PCI_RE = new RegExp(`^\\s*dev\\s+${PCI_TOKEN}\\s*\\{`);
const COMMENT_DEV_PCI_RE = /^\s*#\s*dev\s+[0-9a-fA-F]{4}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\.[0-7]\b/;

function countBracesOutsideComment(line: string): { open: number; close: number } {
	const hashIdx = line.indexOf('#');
	const code = hashIdx >= 0 ? line.slice(0, hashIdx) : line;
	let open = 0;
	let close = 0;
	for (const ch of code) {
		if (ch === '{') open += 1;
		else if (ch === '}') close += 1;
	}
	return { open, close };
}

function normalizeTargetPciList(rawList: string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of rawList) {
		const norm = normalizePciId(raw).toLowerCase();
		if (!norm || seen.has(norm)) continue;
		seen.add(norm);
		out.push(norm);
	}
	return out;
}

/** 纯函数：更新 VPP `/etc/vbras/startup.conf` 文本中的 `dpdk` 白名单。 */
export function updateVbrasStartupDpdkContent(
	content: string,
	targetPcis: string[],
): { content: string; changed: boolean; desiredPcis: string[] } {
	const desiredPcis = normalizeTargetPciList(targetPcis);
	const desiredSet = new Set(desiredPcis);
	const eol = content.includes('\r\n') ? '\r\n' : '\n';
	const hadTrailingNewline = content.endsWith('\n');
	const lines = content.replace(/\r\n/g, '\n').split('\n');
	if (hadTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
		lines.pop();
	}

	const out: string[] = [];
	let foundDpdk = false;
	let inDpdk = false;
	let dpdkDepth = 0;
	let skippingDevBlockDepth: number | null = null;
	let insertAt = -1;
	let dpdkCloseAt = -1;
	const preservedPcis = new Set<string>();

	for (const line of lines) {
		if (!inDpdk) {
			if (!foundDpdk && DPDK_OPEN_RE.test(line)) {
				const br = countBracesOutsideComment(line);
				foundDpdk = true;
				inDpdk = true;
				dpdkDepth = Math.max(1, br.open - br.close);
				out.push(line);
				if (dpdkDepth === 0) {
					inDpdk = false;
				}
				continue;
			}
			out.push(line);
			continue;
		}

		const br = countBracesOutsideComment(line);

		if (skippingDevBlockDepth !== null) {
			dpdkDepth += br.open - br.close;
			if (dpdkDepth < skippingDevBlockDepth) {
				skippingDevBlockDepth = null;
			}
			if (dpdkDepth <= 0) {
				dpdkCloseAt = out.length;
				out.push(line);
				inDpdk = false;
				dpdkDepth = 0;
			}
			continue;
		}

		if (dpdkDepth === 1) {
			const trimmed = line.trim();
			if (COMMENT_DEV_PCI_RE.test(line)) {
				out.push(line);
				insertAt = out.length;
				continue;
			}
			if (NO_PCI_RE.test(line)) {
				continue;
			}
			const singleMatch = SINGLE_DEV_PCI_RE.exec(line);
			if (singleMatch) {
				continue;
			}
			const blockMatch = BLOCK_DEV_PCI_RE.exec(line);
			if (blockMatch && !trimmed.startsWith('#')) {
				const pci = blockMatch[1]!.toLowerCase();
				if (desiredSet.has(pci)) {
					preservedPcis.add(pci);
					out.push(line);
					dpdkDepth += br.open - br.close;
					if (dpdkDepth <= 0) {
						inDpdk = false;
						dpdkDepth = 0;
					}
					continue;
				}
				if (br.open > br.close) {
					skippingDevBlockDepth = dpdkDepth + 1;
					dpdkDepth += br.open - br.close;
				}
				continue;
			}
			if (/^\s*\}\s*(?:#.*)?$/.test(line)) {
				dpdkCloseAt = out.length;
				out.push(line);
				inDpdk = false;
				dpdkDepth = 0;
				continue;
			}
		}

		out.push(line);
		dpdkDepth += br.open - br.close;
		if (dpdkDepth <= 0) {
			dpdkCloseAt = out.length - 1;
			inDpdk = false;
			dpdkDepth = 0;
		}
	}

	const entriesToInsert =
		desiredPcis.length > 0
			? desiredPcis.filter((p) => !preservedPcis.has(p)).map((p) => `\tdev ${p}`)
			: ['\tno-pci'];

	if (!foundDpdk) {
		if (out.length > 0 && out[out.length - 1] !== '') out.push('');
		out.push('dpdk {');
		out.push(...entriesToInsert);
		out.push('}');
	} else {
		const idx = insertAt >= 0 ? insertAt : dpdkCloseAt >= 0 ? dpdkCloseAt : out.length;
		if (entriesToInsert.length > 0) {
			out.splice(idx, 0, ...entriesToInsert);
		}
	}

	const nextContent = out.join(eol) + (hadTrailingNewline || content === '' ? eol : '');
	return {
		content: nextContent,
		changed: nextContent !== content,
		desiredPcis,
	};
}

export function resolveVbrasStartupConfPath(paths: Paths): string {
	const explicit = typeof paths.vbrasStartupConf === 'string' ? paths.vbrasStartupConf.trim() : '';
	if (explicit) return explicit;
	if (paths.base) return path.join(paths.base, 'etc', 'vbras', 'startup.conf');
	return '/etc/vbras/startup.conf';
}

/** 原子同步 `/etc/vbras/startup.conf` 的 DPDK 白名单（文件不存在时安全跳过）。 */
export function syncVbrasStartupDpdkWhitelist(
	paths: Paths,
	targetPcis: string[],
	logs?: string[],
): { exists: boolean; changed: boolean; path: string } {
	const filePath = resolveVbrasStartupConfPath(paths);
	if (!fs.existsSync(filePath)) {
		logs?.push(`未找到 VPP 启动配置 ${filePath}，跳过 DPDK 白名单同步`);
		return { exists: false, changed: false, path: filePath };
	}

	const prevContent = fs.readFileSync(filePath, 'utf8');
	const updated = updateVbrasStartupDpdkContent(prevContent, targetPcis);
	if (!updated.changed) {
		logs?.push(`VPP 启动配置 DPDK 白名单已一致（${filePath}）：${updated.desiredPcis.join(', ') || 'no-pci'}`);
		return { exists: true, changed: false, path: filePath };
	}

	let prevStat: fs.Stats | null = null;
	try {
		prevStat = fs.statSync(filePath);
	} catch {
		prevStat = null;
	}

	const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tmpPath, updated.content, 'utf8');
	if (prevStat) {
		try {
			fs.chmodSync(tmpPath, prevStat.mode & 0o777);
		} catch {
			/* ignore */
		}
		if (process.platform !== 'win32') {
			try {
				fs.chownSync(tmpPath, prevStat.uid, prevStat.gid);
			} catch {
				/* ignore */
			}
		}
	}
	fs.renameSync(tmpPath, filePath);
	logs?.push(`已同步 ${filePath} DPDK 白名单：${updated.desiredPcis.join(', ') || 'no-pci'}`);
	return { exists: true, changed: true, path: filePath };
}
