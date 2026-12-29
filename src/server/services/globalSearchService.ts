import { db, schema } from '../db/index.js';
import { and, asc, gt, like, desc, eq, or } from 'drizzle-orm';
import { getCredentialModeFromExtraConfig, supportsDirectAccountRoutingConnection } from './accountExtraConfig.js';

function hasSessionTokenValue(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function resolveAccountSearchSegment(account: Pick<typeof schema.accounts.$inferSelect, 'accessToken' | 'extraConfig'>): 'session' | 'apikey' {
  const explicit = getCredentialModeFromExtraConfig(account.extraConfig);
  if (explicit === 'apikey') return 'apikey';
  if (explicit === 'session') return 'session';
  return hasSessionTokenValue(account.accessToken) ? 'session' : 'apikey';
}

function normalizeSearchQuery(input: string): string {
  return input.trim().toLowerCase().replace(/\s+/g, ' ');
}

function matchesApiKeyDisplayLabel(query: string): boolean {
  const normalized = normalizeSearchQuery(query);
  return [
    'apikey',
    'api key',
    'api-key',
    'api key 连接',
    'apikey 连接',
    'api key connection',
    'apikey connection',
  ].some((keyword) => normalized.includes(keyword));
}

export async function searchGlobal(query: string, limit = 20) {
  const accountFields = {
    id: schema.accounts.id,
    username: schema.accounts.username,
    status: schema.accounts.status,
    balance: schema.accounts.balance,
    accessToken: schema.accounts.accessToken,
    extraConfig: schema.accounts.extraConfig,
    siteName: schema.sites.name,
  };

  if (typeof query !== 'string' || query.trim().length === 0) {
    return { accounts: [], sites: [], proxyLogs: [], models: [] };
  }

  const q = `%${query.trim()}%`;
  const perCategory = Number.isFinite(limit) ? Math.max(1, Math.min(Math.ceil(limit / 6), 10)) : 4;

  // Search sites
  const sites = await db.select({ id: schema.sites.id, name: schema.sites.name, url: schema.sites.url }).from(schema.sites)
    .where(or(
      like(schema.sites.name, q),
      like(schema.sites.url, q),
      like(schema.sites.platform, q),
    ))
    .limit(perCategory).all();

  // Search accounts (join with sites for site name)
  const accountResults = await db.select(accountFields).from(schema.accounts)
    .innerJoin(schema.sites, eq(schema.accounts.siteId, schema.sites.id))
    .where(or(
      like(schema.accounts.username, q),
      like(schema.sites.name, q),
      like(schema.sites.platform, q),
    ))
    .limit(perCategory).all();
  const apiKeyLabelMatches = matchesApiKeyDisplayLabel(query);
  const apiKeyAccountResults = apiKeyLabelMatches
    ? await db.select(accountFields).from(schema.accounts)
      .innerJoin(schema.sites, eq(schema.accounts.siteId, schema.sites.id))
      .where(or(
        eq(schema.accounts.accessToken, ''),
        like(schema.accounts.extraConfig, '%"credentialMode":"apikey"%'),
      ))
      .limit(perCategory)
      .all()
    : [];
  const accounts = [...new Map([...accountResults, ...apiKeyAccountResults].map((row) => [row.id, {
    id: row.id,
    username: row.username,
    status: row.status,
    balance: row.balance,
    segment: resolveAccountSearchSegment(row),
    site: { name: row.siteName },
  }])).values()].slice(0, perCategory);

  const proxyLogs = await db.select({
    id: schema.proxyLogs.id,
    modelRequested: schema.proxyLogs.modelRequested,
    status: schema.proxyLogs.status,
    latencyMs: schema.proxyLogs.latencyMs,
    createdAt: schema.proxyLogs.createdAt,
  }).from(schema.proxyLogs)
    .where(like(schema.proxyLogs.modelRequested, q))
    .orderBy(desc(schema.proxyLogs.createdAt))
    .limit(perCategory).all();

  // 按主键翻页，避免一次加载全部凭据。排名只在聚合完所有匹配行后截断。
  const pageSize = 500;
  const modelAgg = new Map<string, { accountIds: Set<number>; siteIds: Set<number> }>();
  let cursor: number | undefined;
  while (true) {
    const directAccountModelRows = await db.select({
      id: schema.modelAvailability.id,
      modelName: schema.modelAvailability.modelName,
      accountId: schema.accounts.id,
      siteId: schema.sites.id,
      accessToken: schema.accounts.accessToken,
      apiToken: schema.accounts.apiToken,
    })
      .from(schema.modelAvailability)
      .innerJoin(schema.accounts, eq(schema.modelAvailability.accountId, schema.accounts.id))
      .innerJoin(schema.sites, eq(schema.accounts.siteId, schema.sites.id))
      .where(
        and(
          cursor === undefined ? undefined : gt(schema.modelAvailability.id, cursor),
          like(schema.modelAvailability.modelName, q),
          eq(schema.modelAvailability.available, true),
          eq(schema.accounts.status, 'active'),
          eq(schema.sites.status, 'active'),
        ),
      )
      .orderBy(asc(schema.modelAvailability.id))
      .limit(pageSize)
      .all();

    for (const row of directAccountModelRows) {
      if (!supportsDirectAccountRoutingConnection(row)) continue;
      const key = row.modelName;
      if (!modelAgg.has(key)) {
        modelAgg.set(key, { accountIds: new Set(), siteIds: new Set() });
      }
      const agg = modelAgg.get(key)!;
      agg.accountIds.add(row.accountId);
      agg.siteIds.add(row.siteId);
    }
    if (directAccountModelRows.length < pageSize) break;
    cursor = directAccountModelRows[directAccountModelRows.length - 1].id;
  }

  const models = Array.from(modelAgg.entries())
    .map(([name, agg]) => ({
      name,
      accountCount: agg.accountIds.size,
      siteCount: agg.siteIds.size,
    }))
    .sort((a, b) => {
      if (b.accountCount !== a.accountCount) return b.accountCount - a.accountCount;
      return a.name.localeCompare(b.name);
    })
    .slice(0, perCategory);

  return { accounts, sites, proxyLogs, models };
}
