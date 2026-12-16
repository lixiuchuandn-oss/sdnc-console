import { DataSource } from 'typeorm';
import path from 'path';
import { logger } from '../utils/logger';
import { resolveBackendRoot } from '../utils/resolveBackendRoot';

const dbLog = logger.child('Database');

const envDb = process.env.DB_PATH?.trim();
// SQLite：显式 DB_PATH 时沿用（绝对路径直接用；相对路径相对当前工作目录）；否则用 backend 包目录下 data.sqlite
const DB_PATH = envDb
  ? path.isAbsolute(envDb)
    ? envDb
    : path.resolve(process.cwd(), envDb)
  : path.join(resolveBackendRoot(), 'data.sqlite');

dbLog.info('SQLite 使用文件:', path.resolve(DB_PATH));

export const AppDataSource = new DataSource({
  type: 'sqlite',
  database: DB_PATH,
  synchronize: process.env.DB_SYNC === 'true',
  logging: process.env.DB_LOGGING === 'true',
  extra: {
    busyTimeout: 30000,
  },
  entities: [path.join(__dirname, '..', 'entities', '**', '*.{ts,js}')],
  migrations: [],
  subscribers: [],
});

/** 启用 SQLite WAL 模式以提升并发性能 */
export async function enableWalMode() {
  try {
    if (!AppDataSource.isInitialized) {
      console.warn('[Database] 数据库未初始化，无法启用 WAL 模式');
      return;
    }
    const result = await AppDataSource.query('PRAGMA journal_mode = WAL;');
    await AppDataSource.query('PRAGMA busy_timeout = 30000;');
    dbLog.info('WAL 模式已启用:', result);
  } catch (error) {
    dbLog.warn('启用 WAL 模式失败:', error instanceof Error ? error.message : String(error));
  }
}

/** 兼容旧库：补全 users.passwordChangedAt 列 */
export async function ensureUsersPasswordChangedAtColumn() {
  try {
    if (!AppDataSource.isInitialized) {
      dbLog.warn('数据库未初始化，跳过 users.passwordChangedAt 检查');
      return;
    }
    const cols = await AppDataSource.query(`PRAGMA table_info(users)`);
    const has =
      Array.isArray(cols) && cols.some((c: { name?: string }) => c.name === 'passwordChangedAt');
    if (!has) {
      dbLog.info('为 users 表添加 passwordChangedAt 列...');
      await AppDataSource.query(`ALTER TABLE "users" ADD COLUMN "passwordChangedAt" datetime`);
      await AppDataSource.query(
        `UPDATE "users" SET "passwordChangedAt" = "createdAt" WHERE "passwordChangedAt" IS NULL`,
      );
      dbLog.info('users.passwordChangedAt 已添加并回填');
    }
  } catch (error) {
    dbLog.error(
      'users.passwordChangedAt 迁移失败:',
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
}

/** 兼容旧库：vr_config.rolePreSnapshot（生产默认 DB_SYNC=false，不能靠 synchronize） */
export async function ensureVrConfigRolePreSnapshotColumn() {
  try {
    if (!AppDataSource.isInitialized) {
      dbLog.warn('数据库未初始化，跳过 vr_config.rolePreSnapshot 检查');
      return;
    }
    const tables = await AppDataSource.query(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='vr_config'`,
    );
    if (!Array.isArray(tables) || tables.length === 0) return;
    const cols = await AppDataSource.query(`PRAGMA table_info(vr_config)`);
    const has =
      Array.isArray(cols) && cols.some((c: { name?: string }) => c.name === 'rolePreSnapshot');
    if (!has) {
      dbLog.info('为 vr_config 表添加 rolePreSnapshot 列...');
      await AppDataSource.query(`ALTER TABLE "vr_config" ADD COLUMN "rolePreSnapshot" text`);
      dbLog.info('vr_config.rolePreSnapshot 已添加');
    }
  } catch (error) {
    dbLog.error(
      'vr_config.rolePreSnapshot 迁移失败:',
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
}

/** 兼容旧库：vr_config.paasNicIdentityJson / paasNicIdentityUpdatedAt */
export async function ensureVrConfigPaasNicIdentityColumns() {
  try {
    if (!AppDataSource.isInitialized) {
      dbLog.warn('数据库未初始化，跳过 vr_config.paasNicIdentity 检查');
      return;
    }
    const tables = await AppDataSource.query(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='vr_config'`,
    );
    if (!Array.isArray(tables) || tables.length === 0) return;
    const cols = await AppDataSource.query(`PRAGMA table_info(vr_config)`);
    const names = new Set(
      Array.isArray(cols) ? cols.map((c: { name?: string }) => String(c.name || '')) : [],
    );
    if (!names.has('paasNicIdentityJson')) {
      dbLog.info('为 vr_config 表添加 paasNicIdentityJson 列...');
      await AppDataSource.query(`ALTER TABLE "vr_config" ADD COLUMN "paasNicIdentityJson" text`);
    }
    if (!names.has('paasNicIdentityUpdatedAt')) {
      dbLog.info('为 vr_config 表添加 paasNicIdentityUpdatedAt 列...');
      await AppDataSource.query(
        `ALTER TABLE "vr_config" ADD COLUMN "paasNicIdentityUpdatedAt" datetime`,
      );
    }
  } catch (error) {
    dbLog.error(
      'vr_config.paasNicIdentity 迁移失败:',
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
}

/** 兼容旧库：ibr_ha_group.lastLiveReportJson / lastLiveStatus / lastLiveCheckedAt */
export async function ensureIbrHaGroupLastLiveColumns() {
  try {
    if (!AppDataSource.isInitialized) {
      dbLog.warn('数据库未初始化，跳过 ibr_ha_group.lastLive 检查');
      return;
    }
    const tables = await AppDataSource.query(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='ibr_ha_group'`,
    );
    if (!Array.isArray(tables) || tables.length === 0) return;
    const cols = await AppDataSource.query(`PRAGMA table_info(ibr_ha_group)`);
    const names = new Set(
      Array.isArray(cols) ? cols.map((c: { name?: string }) => String(c.name || '')) : [],
    );
    if (!names.has('lastLiveReportJson')) {
      dbLog.info('为 ibr_ha_group 表添加 lastLiveReportJson 列...');
      await AppDataSource.query(`ALTER TABLE "ibr_ha_group" ADD COLUMN "lastLiveReportJson" text`);
    }
    if (!names.has('lastLiveStatus')) {
      dbLog.info('为 ibr_ha_group 表添加 lastLiveStatus 列...');
      await AppDataSource.query(
        `ALTER TABLE "ibr_ha_group" ADD COLUMN "lastLiveStatus" varchar(32)`,
      );
    }
    if (!names.has('lastLiveCheckedAt')) {
      dbLog.info('为 ibr_ha_group 表添加 lastLiveCheckedAt 列...');
      await AppDataSource.query(
        `ALTER TABLE "ibr_ha_group" ADD COLUMN "lastLiveCheckedAt" datetime`,
      );
    }
  } catch (error) {
    dbLog.error(
      'ibr_ha_group.lastLive 迁移失败:',
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
}

/** 兼容旧库：srv6_tunnels.lastHealth* 与 lastTrafficSnapshotJson */
export async function ensureSrv6TunnelRuntimeSnapshotColumns() {
  try {
    if (!AppDataSource.isInitialized) {
      dbLog.warn('数据库未初始化，跳过 srv6_tunnels.runtimeSnapshot 检查');
      return;
    }
    const tables = await AppDataSource.query(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='srv6_tunnels'`,
    );
    if (!Array.isArray(tables) || tables.length === 0) return;
    const cols = await AppDataSource.query(`PRAGMA table_info(srv6_tunnels)`);
    const names = new Set(
      Array.isArray(cols) ? cols.map((c: { name?: string }) => String(c.name || '')) : [],
    );
    if (!names.has('lastHealthReportJson')) {
      dbLog.info('为 srv6_tunnels 表添加 lastHealthReportJson 列...');
      await AppDataSource.query(`ALTER TABLE "srv6_tunnels" ADD COLUMN "lastHealthReportJson" text`);
    }
    if (!names.has('lastHealthStatus')) {
      dbLog.info('为 srv6_tunnels 表添加 lastHealthStatus 列...');
      await AppDataSource.query(
        `ALTER TABLE "srv6_tunnels" ADD COLUMN "lastHealthStatus" varchar(32)`,
      );
    }
    if (!names.has('lastHealthCheckedAt')) {
      dbLog.info('为 srv6_tunnels 表添加 lastHealthCheckedAt 列...');
      await AppDataSource.query(
        `ALTER TABLE "srv6_tunnels" ADD COLUMN "lastHealthCheckedAt" datetime`,
      );
    }
    if (!names.has('lastTrafficSnapshotJson')) {
      dbLog.info('为 srv6_tunnels 表添加 lastTrafficSnapshotJson 列...');
      await AppDataSource.query(
        `ALTER TABLE "srv6_tunnels" ADD COLUMN "lastTrafficSnapshotJson" text`,
      );
    }
  } catch (error) {
    dbLog.error(
      'srv6_tunnels.runtimeSnapshot 迁移失败:',
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
}
