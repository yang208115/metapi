import { isNonEmptyString } from '../shared/values.js';
import { readFileSync } from 'node:fs';
import type mysql from 'mysql2/promise';
import type pg from 'pg';
import { parseIntoClientConfig } from 'pg-connection-string';
import { config } from '../config.js';

function databaseUrl(connectionString: string): URL {
  try {
    return new URL(connectionString);
  } catch {
    // URL 抛出的异常可能携带含密码的原始输入。
    throw new Error('数据库连接串无效');
  }
}

function verifiedTlsOptions() {
  if (!config.dbSslCaPath) return { rejectUnauthorized: true };
  let ca: string;
  try {
    ca = readFileSync(config.dbSslCaPath, 'utf8');
  } catch {
    throw new Error('无法读取 DB_SSL_CA_PATH 指定的数据库 CA 证书');
  }
  if (!ca.trim()) throw new Error('DB_SSL_CA_PATH 指定的数据库 CA 证书为空');
  return { rejectUnauthorized: true, ca };
}

export function buildMysqlConnectionOptions(uri: string, sslEnabled?: boolean): mysql.ConnectionOptions {
  if (!sslEnabled) return { uri };
  // mysql2 不会合并 URI 和显式 ssl 对象，且需要单独启用主机名校验。
  const raw = databaseUrl(uri).searchParams.get('ssl');
  let ssl: Record<string, unknown> = {};
  if (raw?.trim().startsWith('{')) {
    try {
      ssl = JSON.parse(raw);
    } catch {
      throw new Error('MySQL SSL 配置无效');
    }
  }
  return { uri, ssl: { ...ssl, ...verifiedTlsOptions(), verifyIdentity: true } };
}

export function buildPostgresConnectionOptions(connectionString: string, sslEnabled?: boolean): pg.ClientConfig {
  if (!sslEnabled) return { connectionString };
  const url = databaseUrl(connectionString);
  const params = url.searchParams;
  const tls = verifiedTlsOptions();
  // pg 再次解析连接串时会整体替换 ssl。沿用驱动的证书文件解析，校验策略由这里统一指定。
  params.delete('ssl');
  params.delete('sslmode');
  if (tls.ca) params.delete('sslrootcert');
  const { ssl, sslnegotiation } = parseIntoClientConfig(url.href);
  for (const key of ['sslcert', 'sslkey', 'sslrootcert', 'sslnegotiation']) params.delete(key);

  return {
    connectionString: url.href,
    ...(sslnegotiation ? { sslnegotiation } : {}),
    ssl: { ...(typeof ssl === 'object' ? ssl : {}), ...tls },
  };
}

type MysqlRead = (statement: string) => Promise<Record<string, unknown>[]>;

// socketPath 会让 mysql2 忽略 URL 的主机和端口，TCP 也可能有别名。只比较两条实际连接，
// 不把实例信息持久化到升级高水位。库名按服务端的大小写规则比较，避免连接字符集影响结果。
export async function compareMysqlDatabases(source: MysqlRead, target: MysqlRead) {
  const name = 'SELECT HEX(IF(@@lower_case_table_names = 0, DATABASE(), LOWER(DATABASE()))) AS db_name';
  const [active] = await source(name);
  const [destination] = await target(name);
  if (!isNonEmptyString(active?.db_name) || !isNonEmptyString(destination?.db_name)) return 'unknown';
  if (active.db_name !== destination.db_name) return 'different';

  // SHOW 只返回引擎支持的变量。MySQL 和 MariaDB 分别支持 server_uuid 和 server_uid。
  const variables = "SHOW GLOBAL VARIABLES WHERE Variable_name IN ('server_uuid', 'server_uid')";
  const from = await source(variables);
  const to = await target(variables);
  for (const key of ['server_uuid', 'server_uid']) {
    const left = from.find((row) => row.Variable_name === key)?.Value;
    const right = to.find((row) => row.Variable_name === key)?.Value;
    if (isNonEmptyString(left) && isNonEmptyString(right)) return left === right ? 'same' : 'different';
  }
  return 'unknown';
}
