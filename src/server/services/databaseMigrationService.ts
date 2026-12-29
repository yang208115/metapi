import { getTableColumns, getTableName, sql } from 'drizzle-orm';
import currentSchemaContract from '../db/generated/schemaContract.json' with { type: 'json' };
import { assertDifferentSqliteFile, assertDifferentExternalDatabase, db, runtimeDbDialect, schema } from '../db/index.js';
import {
  createRuntimeSchemaClient,
  ensureRuntimeDatabaseSchema,
  type RuntimeSchemaClient,
  type RuntimeSchemaDialect,
} from '../db/runtimeSchemaBootstrap.js';

export type MigrationDialect = RuntimeSchemaDialect;

export interface DatabaseMigrationInput {
  dialect?: unknown;
  connectionString?: unknown;
  overwrite?: unknown;
  ssl?: unknown;
}

export interface NormalizedDatabaseMigrationInput {
  dialect: MigrationDialect;
  connectionString: string;
  overwrite: boolean;
  ssl: boolean;
}

// 按外键顺序复制业务数据。调试正文和运行时缓存不跨库复制。
const migrationTables = [
  'sites', 'siteApiEndpoints', 'siteDisabledModels', 'siteAnnouncements', 'accounts',
  'accountTokens', 'checkinLogs', 'modelAvailability', 'tokenModelAvailability',
  'tokenRoutes', 'oauthRouteUnits', 'oauthRouteUnitMembers', 'routeChannels', 'routeGroupSources',
  'proxyLogs', 'proxyRequestOutcomes', 'siteDayUsage', 'siteHourUsage', 'modelDayUsage',
  'analyticsProjectionCheckpoints', 'proxyVideoTasks', 'proxyFiles', 'downstreamApiKeys', 'events',
] as const satisfies readonly (keyof typeof schema)[];
type MigrationTable = typeof migrationTables[number];

type BackupSnapshot = {
  version: string;
  timestamp: number;
  accounts: Record<MigrationTable, Array<Record<string, unknown>>>;
  preferences: {
    settings: Array<{ key: string; value: unknown }>;
  };
};

export interface DatabaseMigrationSummary {
  dialect: MigrationDialect;
  connection: string;
  overwrite: boolean;
  version: string;
  timestamp: number;
  rows: Record<MigrationTable | 'settings', number>;
}

type SqlClient = RuntimeSchemaClient;
type SettingRow = typeof schema.settings.$inferSelect;

interface InsertStatement {
  table: string;
  columns: string[];
  values: unknown[];
}

const DIALECTS: MigrationDialect[] = ['sqlite', 'mysql', 'postgres'];
const RUNTIME_DATABASE_SETTING_KEYS = new Set(['db_type', 'db_url', 'db_ssl']);
type SchemaContractShape = {
  tables: Record<string, {
    columns: Record<string, {
      logicalType: string | null;
    }>;
  }>;
};
type LogicalColumnTypeShape = string | null;
const schemaContract = currentSchemaContract as SchemaContractShape;

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  }
  return fallback;
}

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function getColumnLogicalType(
  table: string,
  column: string,
  contract: SchemaContractShape = schemaContract,
): LogicalColumnTypeShape | null {
  return contract.tables[table]?.columns[column]?.logicalType ?? null;
}

function serializeJsonColumnValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

function serializeColumnValue(
  table: string,
  column: string,
  value: unknown,
  contract: SchemaContractShape = schemaContract,
): string | null {
  if (getColumnLogicalType(table, column, contract) === 'json') {
    return serializeJsonColumnValue(value);
  }
  return asNullableString(value);
}

function toJsonString(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function assertDialectUrl(dialect: MigrationDialect, connectionString: string): void {
  if (dialect === 'sqlite') return;
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error(`数据库连接串无效：${dialect} 需要合法 URL`);
  }

  if (dialect === 'postgres' && parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('PostgreSQL 连接串必须以 postgres:// 或 postgresql:// 开头');
  }

  if (dialect === 'mysql' && parsed.protocol !== 'mysql:') {
    throw new Error('MySQL 连接串必须以 mysql:// 开头');
  }
}

function normalizeSqliteTarget(raw: string): string {
  if (!raw) throw new Error('SQLite 目标路径不能为空');
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('SQLite 目标路径不能为空');
  if (trimmed === ':memory:') return trimmed;

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('file://')) {
    const parsed = new URL(trimmed);
    return decodeURIComponent(parsed.pathname);
  }
  if (lower.startsWith('sqlite://')) {
    return trimmed.slice('sqlite://'.length).trim();
  }

  // Guard against accidentally saving a network URL under sqlite dialect.
  // This would be treated as a local sqlite file path and produce a broken runtime DB.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    throw new Error('SQLite 连接串不能是网络 URL，请先选择 MySQL 或 PostgreSQL');
  }
  return trimmed;
}

export function normalizeMigrationInput(input: DatabaseMigrationInput): NormalizedDatabaseMigrationInput {
  const rawDialect = asString(input.dialect).toLowerCase();
  if (!DIALECTS.includes(rawDialect as MigrationDialect)) {
    throw new Error('数据库方言无效，仅支持 sqlite/mysql/postgres');
  }

  const dialect = rawDialect as MigrationDialect;
  let connectionString = asString(input.connectionString);
  if (!connectionString) {
    throw new Error('数据库连接串不能为空');
  }

  if (dialect === 'sqlite') {
    connectionString = normalizeSqliteTarget(connectionString);
  } else {
    assertDialectUrl(dialect, connectionString);
  }

  return {
    dialect,
    connectionString,
    overwrite: input.overwrite === undefined ? true : asBoolean(input.overwrite, true),
    ssl: asBoolean(input.ssl, false),
  };
}

export function maskConnectionString(connectionString: string): string {
  try {
    const parsed = new URL(connectionString);
    if (!parsed.password) return connectionString;
    parsed.password = '***';
    return parsed.toString();
  } catch {
    return connectionString;
  }
}

function quoteIdent(dialect: MigrationDialect, identifier: string): string {
  return dialect === 'mysql' ? `\`${identifier}\`` : `"${identifier}"`;
}

function parseSettingValue(raw: string | null): unknown {
  if (raw === null || raw === undefined) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

async function toBackupSnapshot(source: typeof db): Promise<BackupSnapshot> {
  // PostgreSQL 默认每条语句重新获取快照，跨表复制时须固定到同一版本。
  if (runtimeDbDialect === 'postgres') {
    await source.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
  }
  const settingsRows: SettingRow[] = await source.select().from(schema.settings).all();
  const accounts = {} as BackupSnapshot['accounts'];
  for (const key of migrationTables) {
    accounts[key] = await source.select().from(schema[key]).all();
  }
  // 迁移不转移后台任务租约。日志可能已被清理，目标库从仍保留的最大 ID 继续分配。
  const maxId = accounts.proxyLogs.reduce((max, row) => Math.max(max, Number(row.id)), 0);
  for (const row of accounts.analyticsProjectionCheckpoints) {
    row.leaseOwner = row.leaseToken = row.leaseExpiresAt = null;
    row.lastProxyLogId = Math.min(Number(row.lastProxyLogId), maxId);
    if (Number(row.recomputeFromId) > maxId) row.recomputeFromId = null;
  }
  return {
    version: 'live-db-snapshot',
    timestamp: Date.now(),
    accounts,
    preferences: {
      settings: settingsRows.filter((row) => !RUNTIME_DATABASE_SETTING_KEYS.has(row.key)).map((row) => ({ key: row.key, value: parseSettingValue(row.value) })),
    },
  };
}

async function createClient(input: NormalizedDatabaseMigrationInput): Promise<SqlClient> {
  return createRuntimeSchemaClient(input);
}

async function ensureTargetState(client: SqlClient, overwrite: boolean): Promise<void> {
  if (overwrite) return;
  for (const key of [...migrationTables, 'settings'] as const) {
    const table = quoteIdent(client.dialect, getTableName(schema[key]));
    if (await client.queryScalar(`SELECT 1 FROM ${table} LIMIT 1`)) {
      throw new Error('目标数据库已包含数据。若确认覆盖，请勾选“覆盖目标数据库现有数据”');
    }
  }
}

async function clearTargetData(client: SqlClient): Promise<void> {
  const tables: string[] = [...migrationTables].reverse().map((key) => getTableName(schema[key]));
  tables.push('settings');
  for (const table of tables) {
    await client.execute(`DELETE FROM ${quoteIdent(client.dialect, table)}`);
  }
}

function buildStatements(
  snapshot: BackupSnapshot,
  contract: SchemaContractShape = schemaContract,
): InsertStatement[] {
  const statements: InsertStatement[] = [];

  for (const key of migrationTables) {
    const table = getTableName(schema[key]);
    const fields = Object.entries(getTableColumns(schema[key]));
    const columns = fields.map(([, column]) => column.name);
    for (const row of snapshot.accounts[key] ?? []) {
      const values = fields.map(([property, column]) => {
        const value = row[property];
        if (value == null) return null;
        const type = getColumnLogicalType(table, column.name, contract);
        if (type === 'json') return serializeColumnValue(table, column.name, value, contract);
        if (type === 'boolean') return asBoolean(value, false);
        return value;
      });
      statements.push({ table, columns, values });
    }
  }

  for (const row of snapshot.preferences.settings) {
    if (RUNTIME_DATABASE_SETTING_KEYS.has(row.key)) {
      continue;
    }
    statements.push({
      table: 'settings',
      columns: ['key', 'value'],
      values: [row.key, toJsonString(row.value)],
    });
  }

  return statements;
}

function buildInsertSql(dialect: MigrationDialect, statement: InsertStatement): { sqlText: string; params: unknown[] } {
  const table = quoteIdent(dialect, statement.table);
  const columns = statement.columns.map((item) => quoteIdent(dialect, item)).join(', ');
  const placeholders = statement.columns.map((_, index) => (dialect === 'postgres' ? `$${index + 1}` : '?')).join(', ');
  const params = statement.values.map((value) => {
    if (dialect === 'sqlite' && typeof value === 'boolean') {
      return value ? 1 : 0;
    }
    return value;
  });
  return {
    sqlText: `INSERT INTO ${table} (${columns}) VALUES (${placeholders})`,
    params,
  };
}

async function insertAllRows(client: SqlClient, statements: InsertStatement[]): Promise<void> {
  for (const statement of statements) {
    const { sqlText, params } = buildInsertSql(client.dialect, statement);
    await client.execute(sqlText, params);
  }
}

async function syncPostgresSequences(client: SqlClient): Promise<void> {
  if (client.dialect !== 'postgres') return;
  for (const key of migrationTables) {
    if (!('id' in schema[key])) continue;
    const table = getTableName(schema[key]);
    await client.execute(`SELECT setval(pg_get_serial_sequence('${table}', 'id'), COALESCE(MAX(id), 1), MAX(id) IS NOT NULL) FROM "${table}"`);
  }
}

export async function bootstrapRuntimeDatabaseSchema(input: Pick<NormalizedDatabaseMigrationInput, 'dialect' | 'connectionString' | 'ssl'>): Promise<void> {
  const client = await createClient({
    dialect: input.dialect,
    connectionString: input.connectionString,
    overwrite: true,
    ssl: input.ssl,
  });
  try {
    await ensureRuntimeDatabaseSchema(client);
  } finally {
    await client.close();
  }
}

export async function migrateCurrentDatabase(input: DatabaseMigrationInput): Promise<DatabaseMigrationSummary> {
  const normalized = normalizeMigrationInput(input);
  if (normalized.dialect === 'sqlite') assertDifferentSqliteFile(normalized.connectionString);
  const client = await createClient(normalized);
  let snapshot: BackupSnapshot;
  try {
    await assertDifferentExternalDatabase(client);
    snapshot = await db.transaction(toBackupSnapshot);
    await ensureRuntimeDatabaseSchema(client);
    await ensureTargetState(client, normalized.overwrite);

    await client.begin();
    try {
      if (normalized.overwrite) {
        await clearTargetData(client);
      }
      await insertAllRows(client, buildStatements(snapshot));
      await syncPostgresSequences(client);
      await client.commit();
    } catch (error) {
      await client.rollback();
      throw error;
    }
  } finally {
    await client.close();
  }

  return {
    dialect: normalized.dialect,
    connection: maskConnectionString(normalized.connectionString),
    overwrite: normalized.overwrite,
    version: snapshot.version,
    timestamp: snapshot.timestamp,
    rows: {
      ...Object.fromEntries(migrationTables.map((key) => [key, snapshot.accounts[key].length])) as Record<MigrationTable, number>,
      settings: snapshot.preferences.settings.length,
    },
  };
}

export async function testDatabaseConnection(input: DatabaseMigrationInput): Promise<{ dialect: MigrationDialect; connection: string }> {
  const normalized = normalizeMigrationInput(input);
  const client = await createClient(normalized);
  try {
    await client.execute('SELECT 1');
  } finally {
    await client.close();
  }

  return {
    dialect: normalized.dialect,
    connection: maskConnectionString(normalized.connectionString),
  };
}

export const __databaseMigrationServiceTestUtils = {
  ensureSchema: ensureRuntimeDatabaseSchema,
  buildStatements,
  serializeColumnValue,
};
