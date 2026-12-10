import type { NextFunction, Request, Response } from 'express';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

let upgradeInProgress = false;
let activeJobId: string | null = null;

export function isUpgradeInProgress(): boolean {
  return upgradeInProgress;
}

export function getUpgradeMaintenanceJobId(): string | null {
  return activeJobId;
}

export function setUpgradeInProgress(active: boolean, jobId?: string | null): void {
  upgradeInProgress = active;
  activeJobId = active ? (jobId ? String(jobId) : activeJobId) : null;
}

/** 升级受理期间拦截业务写接口，避免重启窗口半途写库与设备失配 */
export function upgradeMaintenanceMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (upgradeInProgress && MUTATING_METHODS.has(req.method.toUpperCase())) {
    res.status(503).json({
      code: 'UPGRADE_IN_PROGRESS',
      message: '系统正在执行离线升级维护，请稍后再试',
      jobId: activeJobId,
    });
    return;
  }
  next();
}
