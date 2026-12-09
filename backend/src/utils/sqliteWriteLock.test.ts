import { AppDataSource } from '../config/database';
import { isSqliteDb, vrConfigWriteLockKey, withSqliteWriteLock } from './sqliteWriteLock';

describe('sqliteWriteLock', () => {
  const originalOptions = (AppDataSource as unknown as { options?: unknown }).options;

  afterEach(() => {
    (AppDataSource as unknown as { options?: unknown }).options = originalOptions;
  });

  it('isSqliteDb returns false safely when AppDataSource.options is undefined', () => {
    (AppDataSource as unknown as { options?: unknown }).options = undefined;
    expect(isSqliteDb()).toBe(false);
  });

  it('vrConfigWriteLockKey normalizes vrId into unified lock key', () => {
    expect(vrConfigWriteLockKey(' vr-1 ')).toBe('vr-config:vr-1');
  });

  it('serializes concurrent tasks on the same lock key without interleaving', async () => {
    (AppDataSource as unknown as { options?: unknown }).options = { type: 'postgres' };
    const events: string[] = [];

    const run = (label: string, delayMs: number) =>
      withSqliteWriteLock(vrConfigWriteLockKey('vr-1'), async () => {
        events.push(`${label}:start`);
        await new Promise((r) => setTimeout(r, delayMs));
        events.push(`${label}:end`);
        return label;
      });

    const results = await Promise.all([run('first', 20), run('second', 5), run('third', 1)]);
    expect(results).toEqual(['first', 'second', 'third']);
    expect(events).toEqual([
      'first:start',
      'first:end',
      'second:start',
      'second:end',
      'third:start',
      'third:end',
    ]);
  });

  it('supports reentrant nested locking in the same async context without deadlocking', async () => {
    (AppDataSource as unknown as { options?: unknown }).options = { type: 'sqlite' };
    const out = await withSqliteWriteLock(vrConfigWriteLockKey('vr-reentrant'), async () => {
      return withSqliteWriteLock('srv6-vr:other', async () => 'ok');
    });
    expect(out).toBe('ok');
  });

  it('does not let detached child tasks spawned inside lock bypass queued writers after unlock', async () => {
    (AppDataSource as unknown as { options?: unknown }).options = { type: 'postgres' };
    const key = vrConfigWriteLockKey('vr-detached');
    const events: string[] = [];
    let detachedPromise!: Promise<void>;

    await withSqliteWriteLock(key, async () => {
      events.push('A:start');
      detachedPromise = new Promise<void>((r) => setTimeout(r, 30)).then(() =>
        withSqliteWriteLock(key, async () => {
          events.push('detached');
        }),
      );
      events.push('A:end');
    });

    await withSqliteWriteLock(key, async () => {
      events.push('B:start');
      await new Promise((r) => setTimeout(r, 60));
      events.push('B:end');
    });

    await detachedPromise;
    expect(events).toEqual(['A:start', 'A:end', 'B:start', 'B:end', 'detached']);
  });
});
