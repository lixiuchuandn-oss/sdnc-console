import { VRCacheService } from './VRCacheService';
import { fetchAllVR1RowsFromCsm, fetchAllVR3RowsFromCsm } from './vrController';
import { syncVr2ConfigsToPlatform } from './vr2PlatformSync';

jest.mock('../../config/database', () => ({
  AppDataSource: {
    getRepository: jest.fn(),
    driver: { databaseConnection: null },
  },
}));

jest.mock('./vrController', () => ({
  fetchAllVR1RowsFromCsm: jest.fn(),
  fetchAllVR3RowsFromCsm: jest.fn(),
}));

jest.mock('./vr2PlatformSync', () => ({
  syncVr2ConfigsToPlatform: jest.fn(),
}));

const { AppDataSource } = jest.requireMock('../../config/database') as {
  AppDataSource: {
    getRepository: jest.Mock;
    driver: {
      databaseConnection: {
        run: (sql: string, cb: (err: Error | null) => void) => void;
        exec: (sql: string, cb: (err: Error | null) => void) => void;
      } | null;
    };
  };
};

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 50; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('timed out waiting for VR cache sync');
}

const mockFetchVr1 = fetchAllVR1RowsFromCsm as jest.MockedFunction<typeof fetchAllVR1RowsFromCsm>;
const mockFetchVr3 = fetchAllVR3RowsFromCsm as jest.MockedFunction<typeof fetchAllVR3RowsFromCsm>;
const mockSyncVr2 = syncVr2ConfigsToPlatform as jest.MockedFunction<typeof syncVr2ConfigsToPlatform>;

describe('VRCacheService single-flight and fast mode', () => {
  const createRepo = (initial: Array<Record<string, unknown>> = []) => {
    let rows = [...initial];
    return {
      find: jest.fn(async () => [...rows]),
      clear: jest.fn(async () => {
        rows = [];
      }),
      delete: jest.fn(async () => ({ affected: 0 })),
      create: jest.fn((obj: Record<string, unknown>) => ({ ...obj })),
      save: jest.fn(async (entities: Array<Record<string, unknown>>) => {
        rows = [...entities];
        return entities;
      }),
      replaceRowsSilently: (entities: Array<Record<string, unknown>>) => {
        rows = [...entities];
      },
    };
  };

  let basicRepo: ReturnType<typeof createRepo>;
  let extendedRepo: ReturnType<typeof createRepo>;
  let deviceRepo: ReturnType<typeof createRepo>;
  let configRepo: ReturnType<typeof createRepo>;
  let syncBasicRepoFromExecSql: (sql: string) => void;

  beforeEach(() => {
    jest.clearAllMocks();
    basicRepo = createRepo();
    extendedRepo = createRepo();
    deviceRepo = createRepo();
    configRepo = createRepo([{ uuid: 'vr-1', role: 'SPOKE_PE' }]);

    AppDataSource.getRepository.mockImplementation((entity: { name?: string }) => {
      switch (entity?.name) {
        case 'VRCacheBasic':
          return basicRepo;
        case 'VRCacheExtended':
          return extendedRepo;
        case 'VRCacheDevice':
          return deviceRepo;
        case 'VRConfig':
          return configRepo;
        default:
          return createRepo();
      }
    });
    syncBasicRepoFromExecSql = (sql: string) => {
      if (!sql.includes('DELETE FROM "vr_cache_basic";')) return;
      const inserted: Array<Record<string, unknown>> = [];
      for (const line of sql.split('\n')) {
        const m = line.match(
          /^INSERT OR REPLACE INTO "vr_cache_basic" \("uuid", "data", "updated_at"\) VALUES \('((?:[^']|'')*)', '((?:[^']|'')*)', '[^']*'\);$/,
        );
        if (!m) continue;
        inserted.push({
          uuid: m[1].replace(/''/g, "'"),
          data: m[2].replace(/''/g, "'"),
        });
      }
      basicRepo.replaceRowsSilently(inserted);
    };
    AppDataSource.driver.databaseConnection = {
      run: jest.fn((sql: string, cb: (err: Error | null) => void) => cb(null)),
      exec: jest.fn((sql: string, cb: (err: Error | null) => void) => {
        syncBasicRepoFromExecSql(sql);
        cb(null);
      }),
    };
  });

  it('coalesces concurrent full syncAll calls via single-flight', async () => {
    let resolveVr1!: (val: Awaited<ReturnType<typeof fetchAllVR1RowsFromCsm>>) => void;
    mockFetchVr1.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveVr1 = resolve;
        }),
    );
    mockFetchVr3.mockResolvedValue({ rows: [{ uuid: 'vr-1' }], bizError: null, pagesFetched: 1 });
    mockSyncVr2.mockResolvedValue({
      ok: true,
      updated: 0,
      skippedLedger: 1,
      noConfig: 0,
      errors: 0,
      queried: 1,
    });

    const svc = VRCacheService.getInstance();
    const p1 = svc.syncAll({ mode: 'full' });
    const p2 = svc.syncAll({ mode: 'full' });

    await Promise.resolve();
    resolveVr1({ rows: [{ uuid: 'vr-1', name: 'vr-PE1' }], bizError: null, pagesFetched: 1 });

    await Promise.all([p1, p2]);
    expect(mockFetchVr1).toHaveBeenCalledTimes(1);
    expect(mockFetchVr3).toHaveBeenCalledTimes(1);
    expect(svc.getLastSyncDiagnostics()?.vr2_mode).toBe('full');
  });

  it('syncAll(fast) blocks only on missing-role VR2 and schedules full VR2 in background', async () => {
    mockFetchVr1.mockResolvedValue({
      rows: [{ uuid: 'vr-1', name: 'vr-PE1' }],
      bizError: null,
      pagesFetched: 1,
    });
    mockFetchVr3.mockResolvedValue({ rows: [{ uuid: 'vr-1' }], bizError: null, pagesFetched: 1 });

    let releaseBgVr2!: () => void;
    mockSyncVr2
      .mockResolvedValueOnce({
        ok: true,
        updated: 0,
        skippedLedger: 0,
        noConfig: 0,
        errors: 0,
        queried: 0,
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseBgVr2 = () =>
              resolve({
                ok: true,
                updated: 0,
                skippedLedger: 1,
                noConfig: 0,
                errors: 0,
                queried: 1,
              });
          }),
      );

    const svc = VRCacheService.getInstance();
    await svc.syncAll({ mode: 'fast' });

    expect(mockSyncVr2).toHaveBeenNthCalledWith(1, ['vr-1'], { onlyMissingRole: true });
    expect(svc.getLastSyncDiagnostics()?.vr2_mode).toBe('fast-background');
    await waitUntil(() => mockSyncVr2.mock.calls.length >= 2);
    expect(mockSyncVr2).toHaveBeenCalledWith(['vr-1'], { onlyMissingRole: false });

    releaseBgVr2();
    await waitUntil(() => svc.getLastSyncDiagnostics()?.vr2_mode === 'full');
  });

  it('replaces basic cache and device mirror atomically and keeps them when replace fails', async () => {
    mockFetchVr1.mockResolvedValue({
      rows: [{ uuid: 'vr-1', name: 'vr-PE1' }],
      bizError: null,
      pagesFetched: 1,
    });
    mockFetchVr3.mockResolvedValue({ rows: [{ uuid: 'vr-1' }], bizError: null, pagesFetched: 1 });
    mockSyncVr2.mockResolvedValue({
      ok: true,
      updated: 0,
      skippedLedger: 0,
      noConfig: 0,
      errors: 0,
      queried: 1,
    });
    configRepo.find.mockResolvedValue([{ uuid: 'vr-1', name: "o'brien" }]);

    const db = AppDataSource.driver.databaseConnection!;
    const run = db.run as jest.Mock;
    const exec = db.exec as jest.Mock;
    const svc = VRCacheService.getInstance();
    await svc.syncAll({ mode: 'full' });

    expect(run).not.toHaveBeenCalled();
    expect(exec).toHaveBeenCalledTimes(2);
    const basicScript = String(exec.mock.calls[0][0]);
    expect(basicScript.startsWith('BEGIN IMMEDIATE;')).toBe(true);
    expect(basicScript).toContain('DELETE FROM "vr_cache_basic";');
    expect(basicScript).toContain('INSERT OR REPLACE INTO "vr_cache_basic"');
    expect(basicScript).toContain('vr-PE1');
    expect(basicScript.trimEnd().endsWith('COMMIT;')).toBe(true);

    const deviceScript = String(exec.mock.calls[1][0]);
    expect(deviceScript.startsWith('BEGIN IMMEDIATE;')).toBe(true);
    expect(deviceScript).toContain('DELETE FROM "vr_cache_device";');
    expect(deviceScript).toContain("o''brien");
    expect(deviceScript.trimEnd().endsWith('COMMIT;')).toBe(true);
    expect(basicRepo.clear).not.toHaveBeenCalled();
    expect(deviceRepo.clear).not.toHaveBeenCalled();
    expect(svc.getLastSyncDiagnostics()?.vr1.ok).toBe(true);
    expect(svc.getLastSyncDiagnostics()?.vr1.rowCount).toBe(1);
    expect(svc.getLastSyncDiagnostics()?.device.ok).toBe(true);
    expect(svc.getLastSyncDiagnostics()?.device.rowCount).toBe(1);
    expect(svc.getLastSyncDiagnostics()?.device.cache_cleared_on_failure).toBeUndefined();

    run.mockClear();
    exec.mockClear();
    configRepo.find.mockRejectedValueOnce(new Error('db locked'));
    await svc.syncAll({ mode: 'full' });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(String(exec.mock.calls[0][0])).toContain('DELETE FROM "vr_cache_basic";');
    expect(run).not.toHaveBeenCalled();
    expect(deviceRepo.clear).not.toHaveBeenCalled();
    expect(svc.getLastSyncDiagnostics()?.device.ok).toBe(false);
    expect(svc.getLastSyncDiagnostics()?.device.cache_cleared_on_failure).toBeUndefined();

    run.mockClear();
    exec.mockClear();
    configRepo.find.mockResolvedValue([{ uuid: 'vr-1', name: 'vr-PE1' }]);
    exec.mockImplementation((sql: string, cb: (err: Error | null) => void) => {
      if (sql.includes('vr_cache_device')) {
        cb(new Error('exec failed'));
        return;
      }
      syncBasicRepoFromExecSql(sql);
      cb(null);
    });
    await svc.syncAll({ mode: 'full' });
    expect(exec).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledWith('ROLLBACK', expect.any(Function));
    expect(deviceRepo.clear).not.toHaveBeenCalled();
    expect(svc.getLastSyncDiagnostics()?.device.ok).toBe(false);
    expect(svc.getLastSyncDiagnostics()?.device.cache_cleared_on_failure).toBeUndefined();

    run.mockClear();
    exec.mockClear();
    exec.mockImplementation((sql: string, cb: (err: Error | null) => void) => {
      if (sql.includes('vr_cache_basic')) {
        cb(new Error('basic exec failed'));
        return;
      }
      cb(null);
    });
    await svc.syncAll({ mode: 'full' });
    expect(run).toHaveBeenCalledWith('ROLLBACK', expect.any(Function));
    expect(svc.getLastSyncDiagnostics()?.vr1.ok).toBe(false);
  });
});
