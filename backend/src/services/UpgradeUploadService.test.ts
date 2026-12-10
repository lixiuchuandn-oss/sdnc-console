import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { UpgradeUploadService } from './UpgradeUploadService';

describe('UpgradeUploadService', () => {
  let tmpDir: string;
  const origWorkDir = process.env.SDNC_UPDATER_WORK_DIR;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdnc-up-test-'));
    process.env.SDNC_UPDATER_WORK_DIR = tmpDir;
  });

  afterEach(() => {
    if (origWorkDir !== undefined) process.env.SDNC_UPDATER_WORK_DIR = origWorkDir;
    else delete process.env.SDNC_UPDATER_WORK_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('supports multi-chunk upload, SHA256 validation, merge and deletion', async () => {
    const chunk0 = Buffer.alloc(64 * 1024, 0x41);
    const chunk1 = Buffer.from('tail-data-123456', 'utf8');
    const full = Buffer.concat([chunk0, chunk1]);
    const fullSha = crypto.createHash('sha256').update(full).digest('hex');

    const meta = UpgradeUploadService.initUpload({
      fileName: 'sdnc-hotfix-1.0.3-hf.1.zip',
      totalSize: full.length,
      chunkSize: 64 * 1024,
      fileSha256: fullSha,
    });
    expect(meta.totalChunks).toBe(2);

    const sha0 = crypto.createHash('sha256').update(chunk0).digest('hex');
    UpgradeUploadService.saveChunk(meta.uploadId, 0, chunk0, sha0);
    UpgradeUploadService.saveChunk(meta.uploadId, 1, chunk1);

    const merged = await UpgradeUploadService.completeUpload(meta.uploadId);
    expect(merged.sha256).toBe(fullSha);
    expect(merged.sizeBytes).toBe(full.length);
    expect(fs.readFileSync(merged.bundlePath)).toEqual(full);

    expect(UpgradeUploadService.deleteBundleLocal(merged.bundleId)).toBe(true);
    expect(fs.existsSync(merged.bundlePath)).toBe(false);
  });

  it('rejects unsupported extensions, bad chunk SHA256 and path traversal', () => {
    expect(() =>
      UpgradeUploadService.initUpload({ fileName: 'evil.exe', totalSize: 1024 }),
    ).toThrow(/仅支持/);

    const buf = Buffer.from('abc', 'utf8');
    const meta = UpgradeUploadService.initUpload({
      fileName: 'pkg.tar.gz',
      totalSize: buf.length,
      chunkSize: 64 * 1024,
    });
    expect(() => UpgradeUploadService.saveChunk(meta.uploadId, 0, buf, '0'.repeat(64))).toThrow(/SHA256/);
    expect(() => UpgradeUploadService.bundlePath('../escape.zip')).toThrow(/非法/);
  });

  it('cleans up expired upload directories by TTL', () => {
    const oldDir = path.join(tmpDir, 'uploads', 'up-stale');
    fs.mkdirSync(oldDir, { recursive: true });
    const past = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(oldDir, past, past);

    const cleaned = UpgradeUploadService.cleanupExpired(24 * 3600 * 1000);
    expect(cleaned).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(oldDir)).toBe(false);
  });
});
