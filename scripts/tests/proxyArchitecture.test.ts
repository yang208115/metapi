import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildSchemaContractFromSqliteMigrations } from '../../src/server/db/schemaContract.js';
import { generateBootstrapSql, generateUpgradeSql } from '../../src/server/db/schemaArtifactGenerator.js';

const source = (file: string) => readFileSync(join('src/server', file), 'utf8');

test('transformers remain independent of HTTP, route, database and runtime services', () => {
  const root = 'src/server/transformers';
  for (const path of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!path.endsWith('.ts')) continue;
    const text = readFileSync(join(root, path), 'utf8');
    assert.doesNotMatch(text, /from ['"](?:fastify|(?:\.\.\/)+(?:routes|services|proxy-core|db)\/)/, path);
  }
});

test('route writes, protocol sessions and decompression stay below HTTP adapters', () => {
  assert.doesNotMatch(source('routes/api/tokens.ts'), /db\.(?:delete|insert)\(schema\.routeGroupSources\)/);
  assert.match(source('services/routeWriteService.ts'), /db\.transaction/);
  for (const surface of ['chatSurface', 'openAiResponsesSurface', 'geminiSurface']) {
    const code = source('proxy-core/surfaces/' + surface + '.ts');
    assert.match(code, /getSurfaceStreamReader\(/);
    assert.match(code, /recordSurfaceSuccess\(/);
    assert.doesNotMatch(code, /upstream\.text\(\)/);
  }
  assert.doesNotMatch(source('routes/proxy/router.ts'), /node:zlib/);
  assert.doesNotMatch(source('proxy-core/requestDecompression.ts'), /(?:gunzip|inflate|decompress)Sync/i);
});

test('wide usage contract regenerates every dialect and allows only designated columns to widen', () => {
  const previous = buildSchemaContractFromSqliteMigrations(undefined, '0028_proxy_request_outcomes.sql');
  const current = buildSchemaContractFromSqliteMigrations();
  assert.deepEqual(JSON.parse(source('db/generated/schemaContract.json')), current);
  for (const dialect of ['mysql', 'postgres'] as const) {
    assert.equal(generateBootstrapSql(dialect, current), source('db/generated/' + dialect + '.bootstrap.sql'));
    const upgrade = generateUpgradeSql(dialect, current, previous);
    assert.equal(upgrade, source('db/generated/' + dialect + '.upgrade.sql'));
    assert.equal(upgrade.match(/BIGINT/g)?.length, 12);
    assert.doesNotMatch(upgrade, /DROP|ADD COLUMN/);
    assert.doesNotMatch(generateUpgradeSql(dialect, current, current), /ALTER TABLE/);
  }
  const invalid = structuredClone(current);
  invalid.tables.proxy_logs.columns.retry_count.logicalType = 'bigint';
  assert.throws(() => generateUpgradeSql('postgres', invalid, current), /changed column/);
});
