import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getTowerGeneralUploadTempRoot } from '../utils/towerTempPaths';

export const DEFAULT_UPGRADE_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB
export const MAX_UPGRADE_BUNDLE_SIZE = 2 * 1024 * 1024 * 1024; // 2 GiB
const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;

type UploadMeta = {
  uploadId: string;
  fileName: string;
  ext: '.zip' | '.tar.gz';
  totalSize: number;
  chunkSize: number;
  totalChunks: number;
  fileSha256?: string;
  createdAt: string;
};

export function resolveUpgradeWorkRoot(): string {
  const custom = String(process.env.SDNC_UPDATER_WORK_DIR || '').trim();
  if (custom) return path.resolve(custom);
  return path.join(getTowerGeneralUploadTempRoot(), 'sdnc-updater-work');
}

function assertSafeId(raw: string, field = 'id'): string {
  const s = String(raw || '').trim();
  if (!s || !SAFE_ID_RE.test(s) || s === '.' || s === '..') {
    throw new Error(`非法 ${field}`);
  }
  return s;
}

function detectAllowedExt(fileName: string): '.zip' | '.tar.gz' {
  const lower = String(fileName || '').trim().toLowerCase();
  if (lower.endsWith('.zip')) return '.zip';
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return '.tar.gz';
  throw new Error('仅支持 .zip 或 .tar.gz / .tgz 离线升级包');
}

export class UpgradeUploadService {
  private static uploadsDir(): string {
    const dir = path.join(resolveUpgradeWorkRoot(), 'uploads');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private static bundlesDir(): string {
    const dir = path.join(resolveUpgradeWorkRoot(), 'bundles');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private static uploadSessionDir(uploadId: string): string {
    const id = assertSafeId(uploadId, 'uploadId');
    const root = path.resolve(this.uploadsDir());
    const target = path.resolve(path.join(root, id));
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error('上传目录路径越界');
    }
    return target;
  }

  static bundlePath(bundleId: string): string {
    const id = assertSafeId(bundleId, 'bundleId');
    const root = path.resolve(this.bundlesDir());
    const target = path.resolve(path.join(root, id));
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error('包路径越界');
    }
    return target;
  }

  static initUpload(input: {
    fileName: string;
    totalSize: number;
    chunkSize?: number;
    fileSha256?: string;
  }): UploadMeta {
    const ext = detectAllowedExt(input.fileName);
    const totalSize = Number(input.totalSize);
    if (!Number.isFinite(totalSize) || totalSize <= 0 || totalSize > MAX_UPGRADE_BUNDLE_SIZE) {
      throw new Error(`文件大小无效（允许 1B ~ ${MAX_UPGRADE_BUNDLE_SIZE / (1024 * 1024)} MiB）`);
    }
    const reqChunk = input.chunkSize != null ? Number(input.chunkSize) : DEFAULT_UPGRADE_CHUNK_SIZE;
    if (!Number.isFinite(reqChunk) || reqChunk < 64 * 1024 || reqChunk > 32 * 1024 * 1024) {
      throw new Error('分片大小须在 64 KiB ~ 32 MiB 之间');
    }
    const chunkSize = Math.trunc(reqChunk);
    const totalChunks = Math.ceil(totalSize / chunkSize);
    const uploadId = `up-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const dir = this.uploadSessionDir(uploadId);
    fs.mkdirSync(dir, { recursive: true });

    const sha = String(input.fileSha256 || '').trim().toLowerCase() || undefined;
    if (sha && !/^[0-9a-f]{64}$/.test(sha)) {
      throw new Error('fileSha256 格式须为 64 位十六进制字符串');
    }

    const meta: UploadMeta = {
      uploadId,
      fileName: path.basename(String(input.fileName || '').trim()),
      ext,
      totalSize,
      chunkSize,
      totalChunks,
      ...(sha ? { fileSha256: sha } : {}),
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
    return meta;
  }

  private static readMeta(uploadId: string): UploadMeta {
    const dir = this.uploadSessionDir(uploadId);
    const metaPath = path.join(dir, 'meta.json');
    if (!fs.existsSync(metaPath)) {
      throw new Error(`上传会话不存在或已过期: ${uploadId}`);
    }
    return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as UploadMeta;
  }

  static saveChunk(
    uploadId: string,
    index: number,
    data: Buffer,
    expectedSha256?: string,
  ): { uploadId: string; index: number; size: number; sha256: string } {
    const meta = this.readMeta(uploadId);
    if (!Number.isInteger(index) || index < 0 || index >= meta.totalChunks) {
      throw new Error(`分片索引越界: ${index}`);
    }
    if (!Buffer.isBuffer(data) || data.length === 0) {
      throw new Error('分片数据不能为空');
    }
    const actualSha = crypto.createHash('sha256').update(data).digest('hex');
    const wantSha = String(expectedSha256 || '').trim().toLowerCase();
    if (wantSha && actualSha !== wantSha) {
      throw new Error(`分片 ${index} SHA256 校验失败`);
    }
    const dir = this.uploadSessionDir(uploadId);
    const partPath = path.join(dir, `${index}.part`);
    const tmpPath = path.join(dir, `${index}.part.tmp`);
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, partPath);
    return { uploadId: meta.uploadId, index, size: data.length, sha256: actualSha };
  }

  static async completeUpload(
    uploadId: string,
  ): Promise<{ bundleId: string; bundlePath: string; sizeBytes: number; sha256: string }> {
    const meta = this.readMeta(uploadId);
    const dir = this.uploadSessionDir(uploadId);

    for (let i = 0; i < meta.totalChunks; i++) {
      const partPath = path.join(dir, `${i}.part`);
      if (!fs.existsSync(partPath)) {
        throw new Error(`缺少第 ${i} 个分片，请重新上传`);
      }
    }

    const bundleId = `bundle-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${meta.ext}`;
    const outPath = this.bundlePath(bundleId);
    const tmpOut = `${outPath}.merging`;
    const hash = crypto.createHash('sha256');
    let mergedSize = 0;

    try {
      const ws = fs.createWriteStream(tmpOut);
      await new Promise<void>((resolve, reject) => {
        ws.on('error', reject);
        ws.on('finish', resolve);
        (async () => {
          try {
            for (let i = 0; i < meta.totalChunks; i++) {
              const partPath = path.join(dir, `${i}.part`);
              const rs = fs.createReadStream(partPath);
              for await (const chunk of rs) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                hash.update(buf);
                mergedSize += buf.length;
                if (!ws.write(buf)) {
                  await new Promise<void>((r) => ws.once('drain', r));
                }
              }
            }
            ws.end();
          } catch (e) {
            ws.destroy(e instanceof Error ? e : new Error(String(e)));
          }
        })();
      });

      if (mergedSize !== meta.totalSize) {
        throw new Error(`合并大小不一致（期望 ${meta.totalSize}，实际 ${mergedSize}）`);
      }
      const actualSha = hash.digest('hex');
      if (meta.fileSha256 && actualSha !== meta.fileSha256) {
        throw new Error('整包 SHA256 校验失败，请重新上传');
      }
      fs.renameSync(tmpOut, outPath);
      fs.rmSync(dir, { recursive: true, force: true });
      return { bundleId, bundlePath: outPath, sizeBytes: mergedSize, sha256: actualSha };
    } catch (err) {
      fs.rmSync(tmpOut, { force: true });
      throw err;
    }
  }

  static deleteBundleLocal(bundleId: string): boolean {
    const p = this.bundlePath(bundleId);
    if (!fs.existsSync(p)) return false;
    fs.rmSync(p, { force: true });
    return true;
  }

  static cleanupExpired(ttlMs = 24 * 3600 * 1000): number {
    const cutoff = Date.now() - ttlMs;
    let removed = 0;
    for (const dir of [this.uploadsDir(), this.bundlesDir()]) {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs < cutoff) {
            fs.rmSync(full, { recursive: true, force: true });
            removed += 1;
          }
        } catch {
          /* ignore */
        }
      }
    }
    return removed;
  }
}
