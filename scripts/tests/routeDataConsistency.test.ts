import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { linkSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import Database from 'better-sqlite3';

const dir = mkdtempSync(join(tmpdir(), 'metapi-data-'));
const source = join(dir, 'source.db');
const target = join(dir, 'target.db');
process.env.DB_TYPE = 'sqlite';
process.env.DB_URL = source;
await import('../../src/server/db/migrate.js');
const { db, schema, closeDbConnections, switchRuntimeDatabase } = await import('../../src/server/db/index.js');
const { saveRoute } = await import('../../src/server/services/routeWriteService.js');
const { insertRouteChannelsWithAllocatedPriorities, replaceAutomaticRouteChannels } =
  await import('../../src/server/services/routeChannelService.js');
const { searchGlobal } = await import('../../src/server/services/globalSearchService.js');
const { migrateCurrentDatabase } = await import('../../src/server/services/databaseMigrationService.js');
const { config } = await import('../../src/server/config.js');

after(async () => {
  await closeDbConnections();
  rmSync(dir, { recursive: true, force: true });
});

test('invalid group source rolls back the group, replacement and strategy', async () => {
  const { routeId } = await saveRoute({ values: { modelPattern: 'model-a' } });
  const group = { sourceRouteIds: [routeId], replaceSources: true, targetStrategy: 'round_robin' as const };
  const invalid = { ...group, sourceRouteIds: [routeId, 999] };
  const values = { modelPattern: 'group', routeMode: 'explicit_group' };
  await assert.rejects(saveRoute({ values, group: invalid }));
  assert.equal((await db.select().from(schema.tokenRoutes).all()).length, 1);
  const created = await saveRoute({ values, group });
  assert.deepEqual(created.synced, [routeId]);
  await assert.rejects(saveRoute({ id: created.routeId, values: { modelPattern: 'changed' }, group: invalid }));
  const stored = await db.select().from(schema.tokenRoutes).where(eq(schema.tokenRoutes.id, created.routeId)).get();
  assert.equal(stored.modelPattern, 'group');
  assert.equal((await db.select().from(schema.routeGroupSources).get()).sourceRouteId, routeId);
});

test('an independent SQLite operation cannot accidentally join a rolling back transaction', async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const tx = db.transaction(async (client: typeof db) => {
    await client.insert(schema.settings).values({ key: 'rolled-back' }).run();
    started.resolve();
    await resume.promise;
    throw new Error('rollback');
  });
  await started.promise;
  const other = db.insert(schema.settings).values({ key: 'independent', value: 'true' }).run();
  resume.resolve();
  await assert.rejects(tx, /rollback/);
  await other;
  assert.deepEqual((await db.select().from(schema.settings).all()).map((r) => r.key), ['independent']);
});

test('model search counts every direct source before sorting and limiting', async () => {
  await db.insert(schema.sites).values({ name: 'test', url: 'http://localhost', platform: 'openai' }).run();
  const accounts = Array.from({ length: 555 }, (_, i) => ({ siteId: 1, accessToken: i === 554 ? '' : 'test' }));
  await db.insert(schema.accounts).values(accounts).run();
  const models = accounts.map((_, i) => ({ accountId: i + 1, modelName: i < 21 ? 'test-a' : 'test-b', available: true }));
  await db.insert(schema.modelAvailability).values(models).run();
  assert.deepEqual((await searchGlobal('test-', 6)).models, [{ name: 'test-b', accountCount: 533, siteCount: 1 }]);
});

test('channel batch and automatic replacement roll back on the second insert', async () => {
  const { routeId } = await saveRoute({ values: { modelPattern: 'model-b' } });
  const candidate = { accountId: 1, sourceModel: 'model-b' };
  const candidates = [candidate, { ...candidate, accountId: 999 }];
  await assert.rejects(insertRouteChannelsWithAllocatedPriorities({ routeId, candidates }));
  assert.equal((await db.select().from(schema.routeChannels).all()).length, 0);
  await insertRouteChannelsWithAllocatedPriorities({ routeId, candidates: [candidate] });
  const previous = await db.select().from(schema.routeChannels).all();
  await assert.rejects(replaceAutomaticRouteChannels({ routeId, candidates }));
  assert.deepEqual(await db.select().from(schema.routeChannels).all(), previous);

  await db.run(sql.raw("CREATE TRIGGER fail_pattern BEFORE INSERT ON route_channels BEGIN SELECT RAISE(ABORT, 'fail_pattern'); END"));
  await assert.rejects(saveRoute({ values: { modelPattern: 'model-*' }, populatePattern: 'model-*' }));
  assert.equal(await db.select().from(schema.tokenRoutes).where(eq(schema.tokenRoutes.modelPattern, 'model-*')).get(), undefined);
  await db.run(sql.raw('DROP TRIGGER fail_pattern'));
});

test('wide SQLite usage counters round trip safely', async () => {
  const values = { siteId: 1, localDay: '2026-12-29', totalLatencyMs: 8_000_000_000, totalTokens: 6_000_000_000 };
  await db.insert(schema.siteDayUsage).values(values).run();
  const stored = await db.select().from(schema.siteDayUsage).get();
  assert.equal(stored.totalLatencyMs, values.totalLatencyMs);
  assert.equal(stored.totalTokens, values.totalTokens);
  await assert.rejects(async () => db.update(schema.siteDayUsage).set({ totalTokens: 2 ** 53 }).run(), /安全整数/);
});

test('migration rejects path, URL, symlink and hard link aliases before touching source', async () => {
  const sym = join(dir, 'sym.db');
  const hard = join(dir, 'hard.db');
  symlinkSync(source, sym);
  linkSync(source, hard);
  for (const connectionString of [source, pathToFileURL(source).href, 'sqlite://' + source, sym, hard]) {
    await assert.rejects(migrateCurrentDatabase({ dialect: 'sqlite', connectionString, overwrite: true }), /迁移到自身/);
  }
  assert.equal((await db.select().from(schema.accounts).all()).length, 555);
});

test('migrated SQLite target survives a reset and reopen without clearing the startup database', async () => {
  const { performFactoryReset } = await import('../../src/server/services/factoryResetService.js');
  const { stopLogCleanupScheduler } = await import('../../src/server/services/logCleanupScheduler.js');
  const { stopProxyLogRetentionService } = await import('../../src/server/services/proxyLogRetentionService.js');
  await db.insert(schema.proxyRequestOutcomes).values({
    requestId: 'request', startedAt: 'start', completedAt: 'end', downstreamPath: '/v1/messages',
    status: 'success', latencyMs: 50, attemptCount: 1, failedAttemptCount: 0, isStream: true, totalTokens: 4_000_000_000,
  }).run();
  await migrateCurrentDatabase({ dialect: 'sqlite', connectionString: target, overwrite: false });
  await switchRuntimeDatabase('sqlite', target, false);
  assert.equal((await db.select().from(schema.siteDayUsage).get()).totalTokens, 6_000_000_000);
  assert.equal((await db.select().from(schema.proxyRequestOutcomes).get()).totalTokens, 4_000_000_000);
  assert.equal((await db.select().from(schema.accounts).all()).length, 555);
  try {
    await performFactoryReset({ ensureDefaultSitesSeeded: async () => 0 });
    assert.equal(config.dbUrl, target);
    await switchRuntimeDatabase('sqlite', target, false);
    const saved = await db.select().from(schema.settings).where(eq(schema.settings.key, 'db_url')).get();
    assert.equal(JSON.parse(saved.value), target);
    assert.equal((await db.select().from(schema.accounts).all()).length, 0);
    const original = new Database(source, { readonly: true });
    try {
      assert.equal(original.prepare('SELECT count(*) FROM accounts').pluck().get(), 555);
    } finally {
      original.close();
    }
  } finally {
    stopLogCleanupScheduler();
    stopProxyLogRetentionService();
  }
});
