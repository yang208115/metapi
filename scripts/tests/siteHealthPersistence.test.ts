import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { eq, sql } from 'drizzle-orm';

const dir = mkdtempSync(join(tmpdir(), 'metapi-health-'));
process.env.DB_TYPE = 'sqlite';
process.env.DB_URL = join(dir, 'db.sqlite');
await import('../../src/server/db/migrate.js');
const { db, schema, closeDbConnections } = await import('../../src/server/db/index.js');
const { TokenRouter, flushSiteRuntimeHealthPersistence: flush, resetSiteRuntimeHealthState } =
  await import('../../src/server/services/tokenRouter.js');
after(async () => {
  resetSiteRuntimeHealthState();
  await closeDbConnections();
  rmSync(dir, { recursive: true });
});

const model = 'demo';
const key = 'token_router_site_runtime_health_v1';
const site = await db.insert(schema.sites).values({
  name: 'demo', url: 'https://example.test', platform: 'openai',
}).returning().get();
const account = await db.insert(schema.accounts).values({ siteId: site.id, accessToken: 'demo' }).returning().get();
const route = await db.insert(schema.tokenRoutes).values({ modelPattern: model }).returning().get();
const channel = await db.insert(schema.routeChannels).values({ accountId: account.id, routeId: route.id }).returning().get();
const router = new TokenRouter();

async function readSnapshot() {
  const row = await db.select().from(schema.settings).where(eq(schema.settings.key, key)).get();
  assert.ok(row?.value);
  return JSON.parse(row.value);
}

test('repeated health updates and manual clearing reach SQLite', async () => {
  await router.recordFailure(channel.id, { status: 502, modelName: model });
  await flush();
  assert.equal((await readSnapshot()).globalBySiteId[site.id].lastSuccessAtMs, null);
  await router.recordSuccess(channel.id, 120, 0, model);
  await flush();
  assert.equal((await readSnapshot()).globalBySiteId[site.id].recentSuccessCount, 1);
  await router.clearChannelFailureState([channel.id]);
  assert.deepEqual((await readSnapshot()).globalBySiteId, {});
  assert.deepEqual((await readSnapshot()).modelBySiteId, {});
});

test('a failed write leaves the pending snapshot available for retry', async () => {
  await router.recordFailure(channel.id, { status: 502, modelName: model });
  await db.run(sql.raw("CREATE TRIGGER reject_snapshot BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'test'); END"));
  try {
    await assert.rejects(flush());
  } finally {
    await db.run(sql.raw('DROP TRIGGER reject_snapshot'));
  }
  await flush();
  assert.equal((await readSnapshot()).globalBySiteId[site.id].recentFailureCount, 1);
});

test('a change during a write is persisted once for concurrent flushes', async (t) => {
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  // Hold only the settings write while the router records another result.
  const query = db.session.client;
  let writes = 0;
  t.mock.method(db.session, 'client', async (statement, params, method) => {
    if (method === 'run' && params.includes(key) && ++writes === 1) {
      started.resolve();
      await pending.promise;
    }
    return query(statement, params, method);
  });
  await router.recordSuccess(channel.id, 123, 0, model);
  const first = flush();
  await started.promise;
  await router.recordFailure(channel.id, { status: 502, modelName: model });
  const second = flush();
  const third = flush();
  pending.resolve();
  await Promise.all([first, second, third]);
  assert.equal(writes, 2);
  assert.ok((await readSnapshot()).globalBySiteId[site.id].lastFailureAtMs);
});
