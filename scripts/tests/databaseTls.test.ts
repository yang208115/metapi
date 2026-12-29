import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { rootCertificates } from 'node:tls';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { buildConfig, config } from '../../src/server/config.js';
import { buildMysqlConnectionOptions, buildPostgresConnectionOptions } from '../../src/server/db/databaseConnectionOptions.js';
import { createRuntimeSchemaClient } from '../../src/server/db/runtimeSchemaBootstrap.js';
import { introspectLiveSchema, materializeFreshSchema } from '../../src/server/db/schemaIntrospection.js';

const mysqlUri = 'mysql://db.example.com/metapi';
const pgUri = 'postgres://db.example.com/metapi?application_name=gateway&sslmode=require';

test('database TLS enforces identity verification after driver URL parsing', async (t) => {
  const previous = config.dbSslCaPath;
  config.dbSslCaPath = '';
  t.after(() => { config.dbSslCaPath = previous; });
  const uri = new URL(mysqlUri);
  uri.searchParams.set('ssl', JSON.stringify({ ca: rootCertificates[0], verifyIdentity: false }));
  const pool = mysql.createPool(buildMysqlConnectionOptions(uri.href, true));
  t.after(() => pool.end());
  const mysqlTls = pool.pool.config.connectionConfig.ssl;
  assert.equal(mysqlTls.verifyIdentity, true);
  assert.equal(mysqlTls.rejectUnauthorized, true);
  assert.equal(mysqlTls.ca, rootCertificates[0]);

  for (const options of ['ssl=0', 'sslmode=disable', 'sslmode=verify-ca&uselibpqcompat=true']) {
    const client = new pg.Client(buildPostgresConnectionOptions(pgUri + '&' + options, true));
    assert.equal(client.ssl.rejectUnauthorized, true);
    assert.equal(client.ssl.checkServerIdentity, undefined);
    assert.equal(client.connectionParameters.application_name, 'gateway');
  }
});

test('database CA is scoped to TLS connections and overrides the URI', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'metapi-ca-'));
  const previous = config.dbSslCaPath;
  t.after(() => {
    config.dbSslCaPath = previous;
    rmSync(dir, { recursive: true });
  });
  const path = join(dir, 'ca.pem');
  config.dbSslCaPath = buildConfig({ DB_SSL_CA_PATH: '  ' + path + ' ' }).dbSslCaPath;
  assert.deepEqual(buildMysqlConnectionOptions(mysqlUri, false), { uri: mysqlUri });
  assert.deepEqual(buildPostgresConnectionOptions(pgUri, false), { connectionString: pgUri });
  assert.throws(() => buildMysqlConnectionOptions(mysqlUri, true), /DB_SSL_CA_PATH/);
  writeFileSync(path, '  ');
  assert.throws(() => buildPostgresConnectionOptions(pgUri, true), /DB_SSL_CA_PATH/);
  writeFileSync(path, rootCertificates[0]);
  assert.equal(buildMysqlConnectionOptions(mysqlUri, true).ssl.ca, rootCertificates[0]);
  const pgOptions = buildPostgresConnectionOptions(pgUri + '&sslrootcert=unused.pem', true);
  assert.equal(new pg.Client(pgOptions).ssl.ca, rootCertificates[0]);
});

test('bootstrap, migration and introspection use the same verified driver options', async (t) => {
  const previous = config.dbSslCaPath;
  config.dbSslCaPath = '';
  t.after(() => { config.dbSslCaPath = previous; });
  const stop = new Error('stop before network I/O');
  t.mock.method(mysql, 'createConnection', async (options) => {
    assert.equal(options.ssl.rejectUnauthorized, true);
    assert.equal(options.ssl.verifyIdentity, true);
    throw stop;
  });
  t.mock.method(pg.Client.prototype, 'connect', async function () {
    assert.equal(this.ssl.rejectUnauthorized, true);
    throw stop;
  });
  for (const dialect of ['mysql', 'postgres'] as const) {
    const input = { dialect, connectionString: dialect === 'mysql' ? mysqlUri : pgUri, ssl: true };
    await assert.rejects(createRuntimeSchemaClient(input), stop);
    await assert.rejects(introspectLiveSchema(input), stop);
    await assert.rejects(materializeFreshSchema(dialect, input), stop);
  }
});
