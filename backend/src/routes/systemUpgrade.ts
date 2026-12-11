import crypto from 'crypto';
import express, { Router, type Request, type Response } from 'express';
import { AppDataSource } from '../config/database';
import { AuthRequest } from '../middleware/auth';
import { OfflineUpgradeError, OfflineUpgradeService } from '../services/OfflineUpgradeService';
import { UpdaterClientError } from '../services/UpdaterClient';
import { UpgradeUploadService } from '../services/UpgradeUploadService';
import { logger } from '../utils/logger';

const log = logger.child('SystemUpgrade');
const router = Router();

function handleError(res: Response, err: unknown, fallback: string): void {
  if (err instanceof OfflineUpgradeError || err instanceof UpdaterClientError) {
    res.status(err.statusCode).json({ message: err.message });
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  log.error(fallback, msg);
  const status = msg.includes('不存在') ? 404 : msg.includes('非法') || msg.includes('缺少') ? 400 : 500;
  res.status(status).json({ message: msg || fallback });
}

router.get('/status', async (_req: Request, res: Response) => {
  try {
    const data = await OfflineUpgradeService.getStatus();
    res.json({ data });
  } catch (err) {
    handleError(res, err, '获取升级状态失败');
  }
});

router.post('/uploads/init', (req: AuthRequest, res: Response) => {
  try {
    const { fileName, totalSize, chunkSize, fileSha256 } = req.body || {};
    const data = UpgradeUploadService.initUpload({
      fileName: String(fileName || ''),
      totalSize: Number(totalSize),
      chunkSize: chunkSize != null ? Number(chunkSize) : undefined,
      fileSha256: fileSha256 != null ? String(fileSha256) : undefined,
    });
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err instanceof Error ? err.message : '初始化上传失败' });
  }
});

router.put(
  '/uploads/:uploadId/chunks/:index',
  express.raw({ type: 'application/octet-stream', limit: '36mb' }),
  (req: AuthRequest, res: Response) => {
    try {
      const { uploadId, index } = req.params;
      const chunkIdx = Number(index);
      const bodyBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const expectedSha = req.header('x-chunk-sha256') || undefined;
      const data = UpgradeUploadService.saveChunk(uploadId, chunkIdx, bodyBuf, expectedSha);
      res.json({ data });
    } catch (err) {
      res.status(400).json({ message: err instanceof Error ? err.message : '上传分片失败' });
    }
  },
);

router.post('/uploads/:uploadId/complete', async (req: AuthRequest, res: Response) => {
  try {
    const { uploadId } = req.params;
    const merged = await UpgradeUploadService.completeUpload(uploadId);
    let report;
    try {
      report = await OfflineUpgradeService.inspectBundle(merged.bundleId);
    } catch (inspectErr) {
      // 预检异常不会把 bundleId 回给前端，须就地删除合并包避免孤儿文件
      if (inspectErr instanceof UpdaterClientError && inspectErr.statusCode === 400) {
        UpgradeUploadService.deleteBundleLocal(merged.bundleId);
      }
      throw inspectErr;
    }
    res.json({ data: report });
  } catch (err) {
    handleError(res, err, '合并与预检离线包失败');
  }
});

router.delete('/bundles/:bundleId', async (req: AuthRequest, res: Response) => {
  try {
    const data = await OfflineUpgradeService.deleteBundle(req.params.bundleId);
    res.json({ data });
  } catch (err) {
    handleError(res, err, '清理临时离线包失败');
  }
});

router.post('/apply', async (req: AuthRequest, res: Response) => {
  try {
    const bundleId = String(req.body?.bundleId || '').trim();
    if (!bundleId) {
      res.status(400).json({ message: '缺少 bundleId 参数' });
      return;
    }
    const operator = String(req.user?.username || req.user?.id || 'admin');
    const data = await OfflineUpgradeService.applyBundle(bundleId, operator);
    res.status(202).json({ data });
  } catch (err) {
    handleError(res, err, '提交离线升级任务失败');
  }
});

router.get('/jobs/:jobId', async (req: Request, res: Response) => {
  try {
    const data = await OfflineUpgradeService.getJob(req.params.jobId);
    res.json({ data });
  } catch (err) {
    handleError(res, err, '查询升级任务进度失败');
  }
});

router.post('/rollback', async (req: AuthRequest, res: Response) => {
  try {
    const operator = String(req.user?.username || req.user?.id || 'admin');
    const data = await OfflineUpgradeService.rollback(operator);
    res.status(202).json({ data });
  } catch (err) {
    handleError(res, err, '提交回滚任务失败');
  }
});

router.get('/history', async (req: Request, res: Response) => {
  try {
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize || 20) || 20));
    const data = await OfflineUpgradeService.getHistory(page, pageSize);
    res.json({ data });
  } catch (err) {
    handleError(res, err, '读取升级历史失败');
  }
});

/** 供宿主机 sdnc-updater 在冷备 data.sqlite 前触发 WAL checkpoint，校验共享 X-Updater-Token */
export async function handleInternalCheckpoint(req: Request, res: Response): Promise<void> {
  const expected = String(process.env.SDNC_UPDATER_TOKEN || '').trim();
  const got = String(req.header('x-updater-token') || '').trim();
  if (!expected) {
    res.status(503).json({ message: 'SDNC_UPDATER_TOKEN 未配置' });
    return;
  }
  const a = Buffer.from(got, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.status(401).json({ message: '无效 Updater Token' });
    return;
  }
  try {
    if (AppDataSource.isInitialized) {
      await AppDataSource.query('PRAGMA wal_checkpoint(TRUNCATE)');
    }
    res.json({ ok: true, timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ message: err instanceof Error ? err.message : 'WAL checkpoint 失败' });
  }
}

export default router;
