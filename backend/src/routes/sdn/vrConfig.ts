import { Router } from 'express';
import { AppDataSource } from '../../config/database';
import { VRConfig } from '../../entities/vRouter/VRConfig';
import { VRCacheExtended } from '../../entities/vRouter/VRCacheExtended';
import { vrController } from '../../services/vrouter/vrController';
import { vrManagementService } from '../../services/vrouter/vrManagementService';
import {
  inspectDeployDrift,
  mapDeployErrorToResponse,
  type VrConfigDeployDomain,
} from '../../services/vrouter/vrConfigDeploy';
import { checkPermission } from '../../permissions';
import { logger } from '../../utils/logger';
import { freezeSrv6BaselineJson } from '../../utils/stripVrrpOwnedFields';
import { In } from 'typeorm';
import { SRv6Tunnel } from '../../entities/vRouter/SRv6Tunnel';

const vrConfigLog = logger.child('VR-Config');

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function reqPerms(req: import('express').Request): string[] {
  const perms = (req as any).user?.permissions;
  return Array.isArray(perms) ? perms : [];
}

function hasVrConfigRead(req: import('express').Request): boolean {
  const role = (req as any).user?.role;
  if (role === 'super_admin') return true;
  const perms = reqPerms(req);
  return (
    checkPermission(perms, 'networks.vr-config:read') ||
    checkPermission(perms, 'networks.vr-config:write')
  );
}

function hasVrConfigWrite(req: import('express').Request): boolean {
  const role = (req as any).user?.role;
  if (role === 'super_admin') return true;
  return checkPermission(reqPerms(req), 'networks.vr-config:write');
}

export const vrConfigRoutes = Router();

const DEPLOY_DRIFT_DOMAINS = new Set<VrConfigDeployDomain>(['acl', 'nat', 'ipsec', 'srv6']);

// 下发前漂移检测（设备态 vs 平台意图）
vrConfigRoutes.get('/:uuid/deploy-drift', async (req, res) => {
  try {
    const { uuid } = req.params;
    const domain = String(req.query.domain || '').trim() as VrConfigDeployDomain;
    if (!uuid) return res.status(400).json({ message: 'UUID required' });
    if (!DEPLOY_DRIFT_DOMAINS.has(domain)) {
      return res.status(400).json({ message: 'domain 须为 acl | nat | ipsec | srv6' });
    }

    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (
        !(
          role === 'super_admin' ||
          perms.includes('networks.vr-config:read') ||
          perms.includes('networks.vr-config:write')
        )
      ) {
        return res.status(403).json({ message: '权限不足：需要读取权限 networks.vr-config:read' });
      }
    }

    const report = await inspectDeployDrift({ vrId: uuid, domain });
    return res.json({ code: 200, data: report });
  } catch (err: unknown) {
    const { status, body } = mapDeployErrorToResponse(err);
    vrConfigLog.error('deploy-drift error', errMsg(err));
    return res.status(status).json({ message: body.message, code: body.code, conflicts: body.conflicts });
  }
});

// Get Cached VR Config (from DB)
vrConfigRoutes.get('/:uuid/cached', async (req, res) => {
  try {
    if (!hasVrConfigRead(req)) {
      return res.status(403).json({ message: '权限不足：需要读取权限 networks.vr-config:read' });
    }
    const { uuid } = req.params;
    if (!uuid) return res.status(400).json({ message: 'UUID required' });

    const repo = AppDataSource.getRepository(VRConfig);
    const record = await repo.findOne({ where: { uuid } });

    if (!record) {
      return res.status(404).json({ message: 'Cached VR config not found', code: 404 });
    }

    let configData = {};
    try {
      configData = JSON.parse(record.config_json);
    } catch (e) {
      configData = { error: 'Invalid JSON in DB', raw: record.config_json };
    }

    return res.json({
      code: 200,
      msg: 'ok',
      data: configData,
      meta: {
        updatedAt: record.updated_at,
        role: record.role,
        managementIp: record.managementIp || null,
      },
    });
  } catch (err: any) {
    console.error('[VR-CONFIG] get cached error', err);
    return res.status(500).json({ message: err?.message || '内部错误' });
  }
});

function getTenantContext(req: any) {
  const user = req.user;
  if (user && (user as any).tenantId) {
    return {
      tenantId: String((user as any).tenantId),
      organizationId: (user as any).organizationId
        ? String((user as any).organizationId)
        : undefined,
    };
  }
  return null;
}

// Bind VR to Tenant
vrConfigRoutes.post('/bind', async (req, res) => {
  try {
    if (!hasVrConfigWrite(req)) {
      return res.status(403).json({ message: '权限不足：需要写入权限 networks.vr-config:write' });
    }
    const ctx = getTenantContext(req as any);
    const { vm_id, vr_uuid, tenant_id, org_id, device_fingerprint, display_name, vr_type } =
      req.body || {};

    let resolvedTenantId = tenant_id as string | undefined;
    let resolvedOrgId = org_id as string | undefined;

    if (ctx) {
      resolvedTenantId = ctx.tenantId;
      resolvedOrgId = ctx.organizationId || resolvedOrgId;
    }

    // Call shared service
    const result = await vrManagementService.bindVRToTenant({
      vr_uuid,
      tenant_id: resolvedTenantId || '', // Service will validate emptiness
      org_id: resolvedOrgId,
      vm_id,
      device_fingerprint,
      display_name,
      vr_type,
    });

    return res.json(result);
  } catch (err: any) {
    vrConfigLog.error('bind error', errMsg(err));
    if (err.message && err.message.includes('VR已绑定')) {
      return res.status(409).json({ message: err.message, ...err.details });
    }
    if (err.message && (err.message.includes('缺少') || err.message.includes('不支持'))) {
      return res.status(400).json({ message: err.message });
    }
    return res.status(500).json({ message: err?.message || '内部错误' });
  }
});

function canReportManagementIp(req: any): boolean {
  const role = req.user?.role;
  const perms: string[] = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
  if (role === 'super_admin') return true;
  if (checkPermission(perms, 'networks.vr-config:write')) return true;
  // 租户用户可上报自有 VR 管理口（设备侧仍走 public 路由）
  if (role === 'tenant' || req.user?.isTenantUser) return true;
  return false;
}

/**
 * 管理端/租户用户上报 IBR 管理口 IPv4（需 JWT）。
 * 无人值守 IBR 设备请走 `POST /api/public/vr-config/report-management-ip`（vr_uuid 自标识）。
 */
vrConfigRoutes.post('/report-management-ip', async (req, res) => {
  try {
    if (!canReportManagementIp(req as any)) {
      return res.status(403).json({ message: '权限不足：无法上报管理口地址' });
    }

    const ctx = getTenantContext(req as any);
    const { vr_uuid, management_ip, nic_identity } = req.body || {};
    const result = await vrManagementService.reportManagementIp({
      vr_uuid,
      management_ip,
      nic_identity,
      tenant_id: ctx?.tenantId,
    });
    return res.json({ code: 200, data: result });
  } catch (err: any) {
    vrConfigLog.error('report-management-ip error', errMsg(err));
    const status =
      err?.statusCode === 403 ? 403 : err?.message?.includes('格式') || err?.message?.includes('缺少') ? 400 : 500;
    return res.status(status).json({ message: err?.message || '内部错误' });
  }
});

// List VRs (from database)
vrConfigRoutes.get('/list', async (req, res) => {
  try {
    if (!hasVrConfigRead(req)) {
      return res.status(403).json({ message: '权限不足：需要读取权限 networks.vr-config:read' });
    }
    const ctx = getTenantContext(req as any);
    const repository = AppDataSource.getRepository(VRConfig);

    const where: any = {};

    if (ctx) {
      where.tenantId = ctx.tenantId;
      if (ctx.organizationId) {
        where.organizationId = ctx.organizationId;
      }
    } else {
      const tenantId = req.query.tenantId as string | undefined;
      const organizationId = req.query.organizationId as string | undefined;
      if (tenantId) where.tenantId = tenantId;
      if (organizationId) where.organizationId = organizationId;
    }

    const list = Object.keys(where).length
      ? await repository.find({ where, order: { created_at: 'DESC' } })
      : await repository.find({ order: { created_at: 'DESC' } });

    // Fetch extended info for enriching the list
    const extendedRepo = AppDataSource.getRepository(VRCacheExtended);
    const extendedRows = await extendedRepo.find();
    const extendedMap: Record<string, any> = {};
    extendedRows.forEach((row) => {
      try {
        extendedMap[row.uuid] = JSON.parse(row.data);
      } catch (e) {
        // ignore
      }
    });

    // 2. Fetch live list from CSM to mark deleted ones
    let liveUuids: Set<string> | null = null;
    try {
      // Fetch a large page to cover most VRs.
      // TODO: If VR count > 2000, we need pagination loop or a better API.
      // Assuming for now < 2000 VRs is typical for this tenant context or global.
      const liveData = await vrController.getVRList(2000, 1);

      let items: any[] = [];
      if (Array.isArray(liveData)) items = liveData;
      else if (Array.isArray(liveData?.page)) items = liveData.page;
      else if (Array.isArray(liveData?.items)) items = liveData.items;
      else if (Array.isArray(liveData?.data)) items = liveData.data;

      if (items.length > 0) {
        liveUuids = new Set(
          items.map((it: any) => String(it.uuid || it.vr_unique_id || it.id || '').trim()),
        );
      }
    } catch (e) {
      vrConfigLog.warn('Failed to fetch live VR list for sync check:', errMsg(e));
      // If failed, we assume we can't determine, so we don't mark as deleted (or mark all as unknown?)
      // We leave liveUuids as null.
    }

    const data = list.map((item) => {
      const uid = String(item.uuid).trim();
      // If liveUuids is null (fetch failed), we don't mark as deleted.
      // If liveUuids is set, and uid is not in it, it's deleted.
      const isDeleted = liveUuids ? !liveUuids.has(uid) : false;

      const extendedData = extendedMap[uid] || {};

      return {
        vr_unique_id: item.uuid,
        uuid: item.uuid,
        name: item.name || item.uuid,
        tenant_id: item.tenantId,
        org_id: item.organizationId,
        role: item.role,
        bind_status: item.bindStatus,
        management_ip: item.managementIp,
        created_at: item.created_at,
        updated_at: item.updated_at,
        is_deleted: isDeleted,
        // Extended properties
        resourceIndicators: extendedData.resourceIndicators,
        interfaces: extendedData.interfaces,
      };
    });

    return res.json({ items: data });
  } catch (err: any) {
    vrConfigLog.error('list error', errMsg(err));
    return res.status(500).json({ message: err?.message || '内部错误' });
  }
});

// Get real-time VR list from controller (csmctl)
vrConfigRoutes.get('/pagelist', async (req, res) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (
        !(
          role === 'super_admin' ||
          perms.includes('networks.vr-config:read') ||
          perms.includes('networks.vr-config:write')
        )
      ) {
        return res.status(403).json({ message: '权限不足：需要读取权限 networks.vr-config:read' });
      }
    }
    const pageNum = Number(req.query.page_num || 1);
    const pageSize = Number(req.query.page_size || 50);

    const data = await vrController.getVRList(pageSize, pageNum);
    vrConfigLog.debug('getVRList result:', JSON.stringify(data).slice(0, 500));
    return res.json({ code: 200, msg: 'ok', data });
  } catch (err: any) {
    vrConfigLog.error('pagelist error', errMsg(err));
    return res.status(500).json({ code: 500, msg: err?.message || 'internal error' });
  }
});

// Upsert VR config by uuid
vrConfigRoutes.post('/upsert', async (req, res) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (!(role === 'super_admin' || perms.includes('networks.vr-config:write'))) {
        return res.status(403).json({ message: '权限不足：需要写入权限 networks.vr-config:write' });
      }
    }
    const { uuid, config, cloudId, cloudName, vmId } = req.body || {};
    if (!uuid) {
      return res.status(400).json({ code: 400, msg: '缺少必要参数: uuid' });
    }
    if (typeof config === 'undefined') {
      return res.status(400).json({ code: 400, msg: '缺少必要参数: config' });
    }

    const repo = AppDataSource.getRepository(VRConfig);
    let record = await repo.findOne({ where: { uuid } });
    const jsonStr = typeof config === 'string' ? config : JSON.stringify(config);

    const source = String(req.query.source || '').trim();
    if (source === 'expert') {
      const { assertExpertVrConfigWriteAllowed } = await import('../../services/vrouter/vrConfigExpert');
      try {
        await assertExpertVrConfigWriteAllowed(uuid);
      } catch (expertErr: any) {
        if (expertErr?.statusCode === 409) {
          return res.status(409).json({
            code: 409,
            msg: expertErr.message,
            message: expertErr.message,
          });
        }
        throw expertErr;
      }
    }

    const { assertSrv6VrConfigUpsertAllowed } = await import('./srv6.vrLock');
    try {
      await assertSrv6VrConfigUpsertAllowed(uuid, jsonStr);
    } catch (lockErr: any) {
      if (lockErr?.statusCode === 400 || lockErr?.statusCode === 409) {
        return res.status(lockErr.statusCode).json({
          code: lockErr.statusCode,
          msg: lockErr.message,
          message: lockErr.message,
        });
      }
      throw lockErr;
    }

    try {
      const parsedCfg = JSON.parse(jsonStr);
      if (parsedCfg && typeof parsedCfg === 'object' && !Array.isArray(parsedCfg)) {
        const { extractSrv6PrefixFromConfig, validateSrv6SidPrefixPhase1 } = await import('./srv6.validation');
        const sidPrefix = extractSrv6PrefixFromConfig(parsedCfg as Record<string, unknown>);
        if (sidPrefix) {
          const prefixCheck = validateSrv6SidPrefixPhase1(sidPrefix);
          if (!prefixCheck.ok) {
            return res.status(400).json({
              code: 400,
              msg: prefixCheck.message,
              message: prefixCheck.message,
            });
          }
        }
      }
    } catch {
      /* 非 JSON 时保持原有处理逻辑 */
    }

    const { captureRolePreSnapshotIfEmpty, RolePreSnapshotError } = await import(
      '../../services/vrouter/rolePreSnapshot'
    );
    try {
      await captureRolePreSnapshotIfEmpty(uuid);
      // 捕获可能新建行，或写入 rolePreSnapshot。必须重读，避免用捕获前的实体 save 把快照盖回空。
      record = await repo.findOne({ where: { uuid } });
    } catch (capErr: any) {
      if (capErr instanceof RolePreSnapshotError || capErr?.statusCode === 503) {
        return res.status(503).json({
          code: 503,
          msg: capErr.message,
          message: capErr.message,
        });
      }
      throw capErr;
    }

    const { findSrv6TunnelsReferencingVr } = await import('./srv6.references');
    const { listAliveContributionsForVr } = await import('./srv6.sync');
    const { persistSrv6VrEffectiveConfig } = await import('./srv6.sync');
    const srv6Refs = await findSrv6TunnelsReferencingVr(uuid);
    const hasSrv6Baseline = Boolean(record?.srv6BaselineJson?.trim());

    if (record) {
      if (cloudId !== undefined) record.cloudId = cloudId;
      if (cloudName !== undefined) record.cloudName = cloudName;
      if (vmId !== undefined) record.vmId = vmId;

      // P2：有存活隧道时生效配置仍由 baseline+Σcontrib 推导；
      // 角色向导增量先写入基线（pe.lanConfig / inventory / 新接口），再重算。
      // 合并失败必须非 200，禁止静默跳过导致平台丢 LAN/WAN。
      if (hasSrv6Baseline && srv6Refs.length > 0) {
        try {
          const incoming =
            typeof config === 'object' && config && !Array.isArray(config)
              ? (config as Record<string, unknown>)
              : (JSON.parse(jsonStr) as Record<string, unknown>);
          const { parseSrv6Baseline } = await import('./srv6.baseline');
          const {
            mergeRoleWizardIntentIntoBaseline,
            resolveProtectLanVrfsFromBoundIfNames,
          } = await import('./srv6.roleWizardBaseline');
          const { resolveHubLanIfFromTunnel } = await import('./srv6.hub');
          const baseline = parseSrv6Baseline(record);
          if (!baseline) {
            return res.status(409).json({
              code: 409,
              msg: 'SRv6 基线无法解析，已中止保存。请先修复基线或删除相关隧道后再试。',
              message: 'SRv6 基线无法解析，已中止保存。请先修复基线或删除相关隧道后再试。',
            });
          }
          // Hub：仅保护隧道实际绑定的 LAN VRF 与 WAN 口，允许删未绑定残留（如旧 DEDICATED 口 / 空闲 WAN）
          const boundLanIfs = new Set<string>();
          const boundWanIfs = new Set<string>();
          const refIds = [...new Set(srv6Refs.map((r) => r.tunnelId))];
          if (refIds.length) {
            const tunnels = await AppDataSource.getRepository(SRv6Tunnel).find({
              where: { id: In(refIds) },
            });
            for (const t of tunnels) {
              // 仅当本 VR 是该隧道 Hub 槽位时计入绑定 LAN / WAN
              const hubUuid = String(t.hubBindings?.hubPeUuid || '').trim();
              const isHubSlot =
                hubUuid === uuid ||
                (t.hubPeSlot === 'peA' && t.peA === uuid) ||
                (t.hubPeSlot === 'peB' && t.peB === uuid);
              if (!isHubSlot) continue;
              const lanIf = resolveHubLanIfFromTunnel(t);
              if (lanIf) boundLanIfs.add(lanIf);
              const wanIf = String(t.hubBindings?.wanIf || '').trim();
              if (wanIf) boundWanIfs.add(wanIf);
            }
          }
          const protectLanVrfs = resolveProtectLanVrfsFromBoundIfNames(baseline, boundLanIfs);
          const mergeOpts = {
            ...(protectLanVrfs ? { protectLanVrfs } : {}),
            ...(boundWanIfs.size ? { protectWanIfNames: boundWanIfs } : {}),
          };
          const nextBaseline = mergeRoleWizardIntentIntoBaseline(
            baseline,
            incoming,
            Object.keys(mergeOpts).length ? mergeOpts : undefined,
          );
          record.srv6BaselineJson = freezeSrv6BaselineJson(JSON.stringify(nextBaseline));
          record.srv6BaselineAt = new Date();
          await repo.save(record);
        } catch (mergeErr: any) {
          const status =
            mergeErr?.statusCode === 400 || mergeErr?.statusCode === 409
              ? Number(mergeErr.statusCode)
              : 500;
          const msg =
            status === 500
              ? `角色向导基线合并失败，已中止保存：${errMsg(mergeErr)}`
              : errMsg(mergeErr);
          vrConfigLog.warn('role-wizard baseline merge rejected', msg);
          return res.status(status).json({ code: status, msg, message: msg });
        }
        await persistSrv6VrEffectiveConfig(uuid);
        const fresh = await repo.findOne({ where: { uuid } });
        if (fresh) {
          if (cloudId !== undefined) fresh.cloudId = cloudId;
          if (cloudName !== undefined) fresh.cloudName = cloudName;
          if (vmId !== undefined) fresh.vmId = vmId;
          await repo.save(fresh);
          record = fresh;
        }
      } else if (hasSrv6Baseline && srv6Refs.length === 0) {
        // 无存活隧道：允许向导更新，并刷新基线（P4 前过渡）
        record.config_json = jsonStr;
        record.srv6BaselineJson = freezeSrv6BaselineJson(jsonStr);
        record.srv6BaselineAt = new Date();
        record.srv6BaselineTunnelId = null;
        await repo.save(record);
      } else {
        record.config_json = jsonStr;
        await repo.save(record);
      }
    } else {
      record = repo.create({
        uuid,
        config_json: jsonStr,
        cloudId: cloudId || undefined,
        cloudName: cloudName || undefined,
        vmId: vmId || undefined,
      });
      await repo.save(record);
    }

    const recomputed =
      Boolean(record?.srv6BaselineJson?.trim()) &&
      (await listAliveContributionsForVr(uuid)).length > 0;

    return res.json({
      code: 200,
      msg: 'ok',
      data: { uuid, srv6Recomputed: recomputed },
    });
  } catch (err: any) {
    vrConfigLog.error('upsert error', errMsg(err));
    return res.status(500).json({ code: 500, msg: err?.message || 'internal error' });
  }
});

// Set VR role (PE/CE)
vrConfigRoutes.post('/set-role', async (req, res) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (!(role === 'super_admin' || perms.includes('networks.vr-config:write'))) {
        return res.status(403).json({ message: '权限不足：需要写入权限 networks.vr-config:write' });
      }
    }
    const { uuid, role } = req.body || {};
    if (!uuid) {
      return res.status(400).json({ code: 400, msg: '缺少必要参数: uuid' });
    }
    const normalized = String(role || '').toUpperCase();
    if (normalized === 'PE') {
      return res.status(409).json({
        code: 409,
        msg: '角色 PE 已废弃，请使用 SPOKE_PE（Spoke 边缘）或 HUB_PE（Hub 中心）',
        message: '角色 PE 已废弃，请使用 SPOKE_PE（Spoke 边缘）或 HUB_PE（Hub 中心）',
      });
    }
    // 允许 SPOKE_PE, HUB_PE, CE, SASE, 标准
    if (!['SPOKE_PE', 'HUB_PE', 'CE', 'SASE', '标准'].includes(normalized)) {
      return res.status(400).json({ code: 400, msg: '角色仅支持 SPOKE_PE, HUB_PE, CE, SASE 或 标准' });
    }

    const repo = AppDataSource.getRepository(VRConfig);
    let record = await repo.findOne({ where: { uuid } });
    const { assertSrv6VrSetRoleAllowed } = await import('./srv6.vrLock');
    try {
      await assertSrv6VrSetRoleAllowed(uuid, normalized);
    } catch (lockErr: any) {
      if (lockErr?.statusCode === 409) {
        return res.status(409).json({ code: 409, msg: lockErr.message, message: lockErr.message });
      }
      throw lockErr;
    }
    const { captureRolePreSnapshotIfEmpty, RolePreSnapshotError } = await import(
      '../../services/vrouter/rolePreSnapshot'
    );
    try {
      await captureRolePreSnapshotIfEmpty(uuid);
      record = await repo.findOne({ where: { uuid } });
    } catch (capErr: any) {
      if (capErr instanceof RolePreSnapshotError || capErr?.statusCode === 503) {
        return res.status(503).json({
          code: 503,
          msg: capErr.message,
          message: capErr.message,
        });
      }
      throw capErr;
    }
    if (record) {
      record.role = normalized;
      await repo.save(record);
    } else {
      record = repo.create({ uuid, config_json: '{}', role: normalized });
      await repo.save(record);
    }

    return res.json({ code: 200, msg: 'ok', data: { uuid, role: normalized } });
  } catch (err: any) {
    vrConfigLog.error('set-role error', errMsg(err));
    return res.status(500).json({ code: 500, msg: err?.message || 'internal error' });
  }
});

vrConfigRoutes.post('/:uuid/dispatch-full', async (req, res) => {
  try {
    if (!hasVrConfigWrite(req)) {
      return res.status(403).json({ message: '权限不足：需要写入权限 networks.vr-config:write' });
    }
    const uuid = String(req.params.uuid || '').trim();
    const config = req.body?.config ?? req.body;
    if (!uuid) {
      return res.status(400).json({ code: 400, msg: '缺少必要参数: uuid' });
    }
    if (typeof config === 'undefined' || config === null) {
      return res.status(400).json({ code: 400, msg: '缺少必要参数: config' });
    }
    const { dispatchExpertVrConfig, VrConfigExpertError } = await import(
      '../../services/vrouter/vrConfigExpert'
    );
    const { RolePreSnapshotError } = await import('../../services/vrouter/rolePreSnapshot');
    try {
      const data = await dispatchExpertVrConfig(uuid, config);
      return res.json({ code: 200, msg: 'ok', data });
    } catch (err: any) {
      if (err instanceof VrConfigExpertError || err?.statusCode === 409 || err?.statusCode === 400) {
        return res.status(err.statusCode || 409).json({
          code: err.statusCode || 409,
          msg: err.message,
          message: err.message,
        });
      }
      if (err instanceof RolePreSnapshotError || err?.statusCode === 503) {
        return res.status(503).json({ code: 503, msg: err.message, message: err.message });
      }
      throw err;
    }
  } catch (err: any) {
    vrConfigLog.error('dispatch-full error', errMsg(err));
    return res.status(500).json({ code: 500, msg: err?.message || 'internal error' });
  }
});

// Get roles by uuids: VR2 realtime first, then platform vr_config, then VR1 cache (authoritative order)
vrConfigRoutes.get('/roles-vr2', async (req, res) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (
        !(
          role === 'super_admin' ||
          perms.includes('networks.vr-config:read') ||
          perms.includes('networks.vr-config:write')
        )
      ) {
        return res.status(403).json({ message: '权限不足：需要读取权限 networks.vr-config:read' });
      }
    }
    const uuidsParam = String(req.query.uuids || '').trim();
    const uuids = uuidsParam
      ? uuidsParam
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    if (uuids.length === 0) {
      return res.status(400).json({ code: 400, msg: '缺少 uuids 参数' });
    }
    if (uuids.length > 50) {
      return res.status(400).json({ code: 400, msg: 'uuids 单次最多 50 个' });
    }
    const { resolveVrRolesWithFallback } = await import('../../services/vrouter/ibrVrRoleResolve');
    const roleMap = await resolveVrRolesWithFallback(uuids);
    const roles = Object.fromEntries(roleMap);
    return res.json({ code: 200, msg: 'ok', data: { roles, source: 'vr2-prefer-fallback' } });
  } catch (err: unknown) {
    vrConfigLog.error('roles-vr2 error', errMsg(err));
    return res.status(500).json({ code: 500, msg: errMsg(err) || 'internal error' });
  }
});

// Get roles by uuids (optional); returns mapping { uuid: role }
vrConfigRoutes.get('/roles', async (req, res) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (
        !(
          role === 'super_admin' ||
          perms.includes('networks.vr-config:read') ||
          perms.includes('networks.vr-config:write')
        )
      ) {
        return res.status(403).json({ message: '权限不足：需要读取权限 networks.vr-config:read' });
      }
    }
    const uuidsParam = String(req.query.uuids || '').trim();
    const uuids = uuidsParam
      ? uuidsParam
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    const repo = AppDataSource.getRepository(VRConfig);
    let records: VRConfig[];
    if (uuids && uuids.length) {
      records = await repo.find({ where: uuids.map((u) => ({ uuid: u })) });
    } else {
      records = await repo.find();
    }

    const roles: Record<string, string> = {};
    for (const r of records) {
      if (r.role) roles[r.uuid] = r.role;
    }
    return res.json({ code: 200, msg: 'ok', data: { roles } });
  } catch (err: any) {
    vrConfigLog.error('roles error', errMsg(err));
    return res.status(500).json({ code: 500, msg: err?.message || 'internal error' });
  }
});

// Get VR config by uuid
vrConfigRoutes.get('/:uuid', async (req, res) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (
        !(
          role === 'super_admin' ||
          perms.includes('networks.vr-config:read') ||
          perms.includes('networks.vr-config:write')
        )
      ) {
        return res.status(403).json({ message: '权限不足：需要读取权限 networks.vr-config:read' });
      }
    }
    const { uuid } = req.params;
    const repo = AppDataSource.getRepository(VRConfig);
    const record = await repo.findOne({ where: { uuid } });
    if (!record) {
      return res.status(404).json({ code: 404, msg: '未找到VR配置', data: null });
    }
    let data: any;
    try {
      data = JSON.parse(record.config_json);
    } catch {
      data = record.config_json;
    }

    // Mix in metadata fields
    if (typeof data === 'object' && data !== null) {
      if (record.cloudId) data.cloudId = record.cloudId;
      if (record.cloudName) data.cloudName = record.cloudName;
      if (record.vmId) data.vmId = record.vmId;
    }

    return res.json({ code: 200, msg: 'ok', data });
  } catch (err: any) {
    vrConfigLog.error('get error', errMsg(err));
    return res.status(500).json({ code: 500, msg: err?.message || 'internal error' });
  }
});

// Get Real-time VR config from CSMCTL
vrConfigRoutes.get('/:uuid/realtime', async (req, res) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (
        !(
          role === 'super_admin' ||
          perms.includes('networks.vr-config:read') ||
          perms.includes('networks.vr-config:write')
        )
      ) {
        return res.status(403).json({ message: '权限不足：需要读取权限 networks.vr-config:read' });
      }
    }
    const { uuid } = req.params;

    // Call controller to get raw config from CSMCTL
    const data = await vrController.getVRConfig(uuid);

    // Return raw data directly
    return res.json({ code: 200, msg: 'ok', data });
  } catch (err: any) {
    vrConfigLog.error('realtime error', errMsg(err));
    // Forward upstream error details if available
    return res.status(500).json({ code: 500, msg: err?.message || 'internal error' });
  }
});

// Delete VR config by uuid
vrConfigRoutes.delete('/:uuid', async (req, res) => {
  try {
    {
      const role = (req as any).user?.role;
      const perms: string[] = Array.isArray((req as any).user?.permissions)
        ? (req as any).user?.permissions
        : [];
      if (!(role === 'super_admin' || perms.includes('networks.vr-config:write'))) {
        return res.status(403).json({ message: '权限不足：需要写入权限 networks.vr-config:write' });
      }
    }
    const { uuid } = req.params;
    const repo = AppDataSource.getRepository(VRConfig);
    const result = await repo.delete({ uuid });

    if (result.affected === 0) {
      return res.status(404).json({ code: 404, msg: '未找到VR配置或删除失败' });
    }

    return res.json({ code: 200, msg: 'ok', data: { uuid } });
  } catch (err: any) {
    vrConfigLog.error('delete error', errMsg(err));
    return res.status(500).json({ code: 500, msg: err?.message || 'internal error' });
  }
});
