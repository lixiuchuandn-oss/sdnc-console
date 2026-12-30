/**
 * 手工回归：npx tsx src/services/network/vbrasStartupConf.selftest.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Paths } from '../../vrwizard.js';
import { syncVbrasStartupDpdkWhitelist, updateVbrasStartupDpdkContent } from './vbrasStartupConf.js';

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

const sampleCe3 = [
	'unix {',
	'  nodaemon',
	'}',
	' dpdk {',
	'\tdev default {',
	'\t\tnum-rx-queues 2',
	'\t}',
	'\t## Whitelist specific interface by specifying PCI address',
	'\t# dev 0000:02:00.0',
	'dev 0000:00:07.0',
	'dev 0000:00:08.0',
	'\t## Blacklist',
	'\t# blacklist 8086:10fb',
	' }',
	'plugins {',
	'\tpath /usr/lib/x86_64-linux-gnu/vbras_plugins',
	'}',
	'',
].join('\n');

// 1. 新增 0000:00:0a.0，保留 dev default 和注释
const addRes = updateVbrasStartupDpdkContent(sampleCe3, ['0000:00:07.0', '0000:00:08.0', '0000:00:0a.0']);
assert(addRes.changed, '新增 PCI 应标记 changed=true');
assert(addRes.content.includes('dev default {') && addRes.content.includes('num-rx-queues 2'), '必须保留 dev default');
assert(addRes.content.includes('# dev 0000:02:00.0'), '必须保留注释示例');
assert(addRes.content.includes('\tdev 0000:00:07.0'), '应包含 07.0');
assert(addRes.content.includes('\tdev 0000:00:08.0'), '应包含 08.0');
assert(addRes.content.includes('\tdev 0000:00:0a.0'), '应包含 0a.0');
assert(!addRes.content.includes('\n\tno-pci'), '非空列表不应包含 no-pci');

// 2. 幂等
const idemp = updateVbrasStartupDpdkContent(addRes.content, ['0000:00:07.0', '0000:00:08.0', '0000:00:0a.0']);
assert(!idemp.changed, '重复同步相同 PCI 应为幂等 changed=false');

// 3. 移除 0000:00:08.0
const rmRes = updateVbrasStartupDpdkContent(addRes.content, ['0000:00:07.0']);
assert(rmRes.changed, '移出 PCI 应标记 changed=true');
assert(rmRes.content.includes('\tdev 0000:00:07.0'), '应保留 07.0');
assert(!rmRes.content.includes('dev 0000:00:08.0'), '应移除 08.0');
assert(!rmRes.content.includes('dev 0000:00:0a.0'), '应移除 0a.0');

// 4. 空列表写入 no-pci，再恢复接管自动移除 no-pci
const emptyRes = updateVbrasStartupDpdkContent(rmRes.content, []);
assert(emptyRes.changed && emptyRes.content.includes('\tno-pci'), '空池应写入 no-pci');
assert(!emptyRes.content.includes('\tdev 0000:00:07.0'), '空池应移除所有 dev PCI');
const restoreRes = updateVbrasStartupDpdkContent(emptyRes.content, ['0000:00:07.0']);
assert(!restoreRes.content.includes('\tno-pci') && restoreRes.content.includes('\tdev 0000:00:07.0'), '恢复接管应去掉 no-pci');

// 5. 多行 dev <PCI> { ... } 保留在池口、删除移出口
const multiBlock = [
	'dpdk {',
	'\t# dev 0000:02:00.0',
	'\tdev 0000:00:07.0 {',
	'\t\tnum-rx-queues 4',
	'\t}',
	'\tdev 0000:00:08.0 {',
	'\t\tnum-rx-queues 2',
	'\t}',
	'}',
	'',
].join('\n');
const mbRes = updateVbrasStartupDpdkContent(multiBlock, ['0000:00:07.0', '0000:00:0a.0']);
assert(mbRes.content.includes('dev 0000:00:07.0 {') && mbRes.content.includes('num-rx-queues 4'), '保留在池多行 dev 块');
assert(!mbRes.content.includes('0000:00:08.0'), '移除移出的多行 dev 块');
assert((mbRes.content.match(/0000:00:07\.0/g) ?? []).length === 1, '保留多行块的 PCI 不得重复插入');
assert(mbRes.content.includes('\tdev 0000:00:0a.0'), '新增 0a.0');

// 6. 文件同步 API（含缺失文件跳过）
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paas-vbras-conf-'));
try {
	const missingPath = path.join(tmp, 'missing.conf');
	const miss = syncVbrasStartupDpdkWhitelist({ base: tmp, vbrasStartupConf: missingPath } as Paths, ['0000:00:07.0']);
	assert(!miss.exists && !miss.changed, '缺失文件应安全跳过');

	const confPath = path.join(tmp, 'startup.conf');
	fs.writeFileSync(confPath, sampleCe3, 'utf8');
	const sync1 = syncVbrasStartupDpdkWhitelist({ base: tmp, vbrasStartupConf: confPath } as Paths, ['0000:00:07.0', '0000:00:0a.0']);
	assert(sync1.exists && sync1.changed, '首次写入应成功');
	const saved = fs.readFileSync(confPath, 'utf8');
	assert(saved.includes('\tdev 0000:00:0a.0') && !saved.includes('0000:00:08.0'), '落盘内容正确');
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('vbrasStartupConf.selftest: ok');
