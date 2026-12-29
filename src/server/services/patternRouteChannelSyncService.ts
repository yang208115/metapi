import { and, eq, inArray } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { clearRouteDecisionSnapshots } from './routeDecisionSnapshotStore.js';
import { invalidateTokenRouterCache, matchesModelPattern, normalizeModelAlias } from './tokenRouter.js';
import { normalizeTokenRouteMode } from '../../shared/tokenRouteContract.js';
import { isExactTokenRouteModelPattern } from '../../shared/tokenRoutePatterns.js';
import { upsertSetting } from '../db/upsertSetting.js';

type DbExecutor = Pick<typeof db, 'select' | 'insert' | 'delete'>;

const MODEL_EXCLUSIONS_SETTING_KEY = 'token_route_deleted_model_exclusions_v1';

type PatternRouteChannelCandidate = {
  accountId: number;
  oauthRouteUnitId: number | null;
  sourceModel: string;
  priority: number;
  weight: number;
  enabled: boolean;
};

export type PatternRouteChannelSyncResult = {
  rebuiltRoutes: number;
  routeIds: number[];
  removedChannels: number;
  createdChannels: number;
};

export type RebuildPatternRouteOptions = {
  excludeExactModelPatterns?: string[];
  includeModelPatterns?: string[];
};

type PatternRouteChannelAffectedRouteSnapshot = {
  modelPattern: string;
  routeMode?: string | null;
  enabled?: boolean | null;
};

type SyncPatternRouteChannelsAfterAffectedRouteChangesInput = {
  affectedRouteIds?: number[];
  removedRoutes?: PatternRouteChannelAffectedRouteSnapshot[];
  rebuildAllPatternRoutes?: boolean;
};

// Route mutations can arrive concurrently from separate requests.  Keep the
// read/modify/write of the persisted exclusion set and the corresponding
// pattern replacement together so one deletion cannot overwrite another.
let patternRouteMutationTail: Promise<void> = Promise.resolve();

async function withPatternRouteMutation<T>(operation: () => Promise<T>): Promise<T> {
  const previous = patternRouteMutationTail;
  let release!: () => void;
  patternRouteMutationTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

type RouteModeModelPattern = {
  modelPattern: string;
  routeMode?: string | null;
};

function isPatternGroupRoute(route: RouteModeModelPattern): boolean {
  return normalizeTokenRouteMode(route.routeMode) !== 'explicit_group'
    && !isExactTokenRouteModelPattern(route.modelPattern);
}

function isExactSourceRoute(route: RouteModeModelPattern): boolean {
  return normalizeTokenRouteMode(route.routeMode) !== 'explicit_group'
    && isExactTokenRouteModelPattern(route.modelPattern);
}

function normalizeAffectedRouteIds(routeIds: number[] | undefined): number[] {
  const normalized: number[] = [];
  for (const rawRouteId of routeIds || []) {
    const routeId = Math.trunc(Number(rawRouteId));
    if (!Number.isFinite(routeId) || routeId <= 0 || normalized.includes(routeId)) continue;
    normalized.push(routeId);
  }
  return normalized;
}

function createEmptyPatternRouteChannelSyncResult(): PatternRouteChannelSyncResult {
  return {
    rebuiltRoutes: 0,
    routeIds: [],
    removedChannels: 0,
    createdChannels: 0,
  };
}

function collectRemovedExactModelPatterns(routes: PatternRouteChannelAffectedRouteSnapshot[] | undefined): string[] {
  const normalized: string[] = [];
  for (const route of routes || []) {
    if (!isExactSourceRoute(route) || route.enabled !== true) continue;
    const modelPattern = route.modelPattern.trim();
    const modelKey = normalizeModelKey(modelPattern);
    if (!modelKey || normalized.some((item) => normalizeModelKey(item) === modelKey)) continue;
    normalized.push(modelPattern);
  }
  return normalized;
}

function normalizeModelKey(modelName: string): string {
  return normalizeModelAlias(modelName);
}

async function getPersistedModelExclusions(database: DbExecutor = db): Promise<Set<string>> {
  const row = await database.select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, MODEL_EXCLUSIONS_SETTING_KEY))
    .get();
  if (!row?.value) return new Set();
  try {
    const parsed = JSON.parse(row.value);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed
      .filter((modelName): modelName is string => typeof modelName === 'string')
      .map(normalizeModelKey)
      .filter(Boolean));
  } catch {
    return new Set();
  }
}

async function savePersistedModelExclusions(
  exclusions: Set<string>,
  database: DbExecutor = db,
): Promise<void> {
  await upsertSetting(
    MODEL_EXCLUSIONS_SETTING_KEY,
    [...exclusions].sort(),
    database as typeof db,
  );
}

async function persistModelExclusions(
  modelPatterns: string[],
  database: DbExecutor = db,
): Promise<void> {
  const exclusions = new Set(modelPatterns.map(normalizeModelKey).filter(Boolean));
  if (exclusions.size === 0) return;
  const existing = await getPersistedModelExclusions(database);
  let changed = false;
  for (const modelName of exclusions) {
    if (existing.has(modelName)) continue;
    existing.add(modelName);
    changed = true;
  }
  if (changed) await savePersistedModelExclusions(existing, database);
}

async function clearModelExclusions(
  modelPatterns: string[],
  database: DbExecutor = db,
): Promise<void> {
  const exclusions = new Set(modelPatterns.map(normalizeModelKey).filter(Boolean));
  if (exclusions.size === 0) return;
  const existing = await getPersistedModelExclusions(database);
  let changed = false;
  for (const modelName of exclusions) {
    if (!existing.delete(modelName)) continue;
    changed = true;
  }
  if (changed) await savePersistedModelExclusions(existing, database);
}

function buildChannelPairKey(input: {
  accountId: number;
  oauthRouteUnitId?: number | null;
  sourceModel: string | null;
}): string {
  const sourceModel = (input.sourceModel || '').trim().toLowerCase();
  if (typeof input.oauthRouteUnitId === 'number' && Number.isFinite(input.oauthRouteUnitId) && input.oauthRouteUnitId > 0) {
    return `route-unit:${input.oauthRouteUnitId}::${sourceModel}`;
  }
  return `account:${input.accountId}::${sourceModel}`;
}

async function getMatchedExactRouteChannelCandidates(
  modelPattern: string,
  excludedExactModelNames: Set<string>,
  database: DbExecutor = db,
): Promise<{
  candidates: PatternRouteChannelCandidate[];
  exactModelNames: Set<string>;
}> {
  const matchedExactRoutes = (await database.select().from(schema.tokenRoutes).all())
    .filter((route) => (
      normalizeTokenRouteMode(route.routeMode) !== 'explicit_group'
      && isExactTokenRouteModelPattern(route.modelPattern)
      && matchesModelPattern(route.modelPattern, modelPattern)
    ));

  const exactModelNames = new Set<string>(excludedExactModelNames);
  for (const route of matchedExactRoutes) {
    exactModelNames.add(normalizeModelKey(route.modelPattern));
  }

  const enabledRoutes = matchedExactRoutes.filter((route) => route.enabled);
  if (enabledRoutes.length === 0) {
    return { candidates: [], exactModelNames };
  }

  const routeMap = new Map<number, typeof enabledRoutes[number]>();
  for (const route of enabledRoutes) routeMap.set(route.id, route);

  const channels = await database.select().from(schema.routeChannels)
    .where(inArray(schema.routeChannels.routeId, enabledRoutes.map((route) => route.id)))
    .all();

  return {
    exactModelNames,
    candidates: channels.map((channel) => ({
      accountId: channel.accountId,
      oauthRouteUnitId: channel.oauthRouteUnitId ?? null,
      sourceModel: (channel.sourceModel || routeMap.get(channel.routeId)?.modelPattern || '').trim(),
      priority: channel.priority ?? 0,
      weight: channel.weight ?? 10,
      enabled: !!channel.enabled,
    })).filter((candidate) => candidate.sourceModel.length > 0),
  };
}

async function populateRouteChannelsByModelPatternInternal(
  routeId: number,
  modelPattern: string,
  options: RebuildPatternRouteOptions = {},
  database: DbExecutor = db,
): Promise<number> {
  const excludedExactModelNames = new Set(
    (options.excludeExactModelPatterns || [])
      .map(normalizeModelKey)
      .filter(Boolean),
  );
  if (!isExactTokenRouteModelPattern(modelPattern)) {
    for (const modelName of await getPersistedModelExclusions(database)) {
      excludedExactModelNames.add(modelName);
    }
  }
  const routeCandidates = await getMatchedExactRouteChannelCandidates(modelPattern, excludedExactModelNames, database);
  const candidates = routeCandidates.candidates;
  if (candidates.length === 0) return 0;

  const existingChannels = await database.select().from(schema.routeChannels)
    .where(eq(schema.routeChannels.routeId, routeId))
    .all();
  const existingPairs = new Set(existingChannels.map((channel) => buildChannelPairKey({
    accountId: channel.accountId,
    oauthRouteUnitId: channel.oauthRouteUnitId ?? null,
    sourceModel: channel.sourceModel,
  })));

  let created = 0;
  for (const candidate of candidates) {
    const pairKey = buildChannelPairKey(candidate);
    if (existingPairs.has(pairKey)) continue;
    await database.insert(schema.routeChannels).values({
      routeId,
      accountId: candidate.accountId,
      tokenId: null,
      oauthRouteUnitId: candidate.oauthRouteUnitId,
      sourceModel: candidate.sourceModel,
      priority: candidate.priority,
      weight: candidate.weight,
      enabled: candidate.enabled,
      manualOverride: false,
    }).run();
    existingPairs.add(pairKey);
    created += 1;
  }

  return created;
}

export async function populateRouteChannelsByModelPattern(
  routeId: number,
  modelPattern: string,
  options: RebuildPatternRouteOptions = {},
  database: DbExecutor = db,
): Promise<number> {
  if (database !== db) return populateRouteChannelsByModelPatternInternal(routeId, modelPattern, options, database);
  return withPatternRouteMutation(() => db.transaction((tx: typeof db) =>
    populateRouteChannelsByModelPatternInternal(routeId, modelPattern, options, tx)));
}

async function rebuildAutomaticRouteChannelsByModelPatternInternal(
  routeId: number,
  modelPattern: string,
  options: RebuildPatternRouteOptions,
  tx: typeof db,
): Promise<PatternRouteChannelSyncResult> {
  const removableChannels = await tx.select().from(schema.routeChannels)
    .where(
      and(
        eq(schema.routeChannels.routeId, routeId),
        eq(schema.routeChannels.manualOverride, false),
      ),
    )
    .all();

  for (const channel of removableChannels) {
    await tx.delete(schema.routeChannels).where(eq(schema.routeChannels.id, channel.id)).run();
  }

  const createdChannels = await populateRouteChannelsByModelPatternInternal(routeId, modelPattern, options, tx);
  const removedChannels = removableChannels.length;
  if (removedChannels || createdChannels) await clearRouteDecisionSnapshots([routeId], tx);

  return {
    rebuiltRoutes: 1,
    routeIds: [routeId],
    removedChannels,
    createdChannels,
  };
}

export async function rebuildAutomaticRouteChannelsByModelPattern(
  routeId: number,
  modelPattern: string,
  options: RebuildPatternRouteOptions = {},
  database?: typeof db,
): Promise<PatternRouteChannelSyncResult> {
  if (database) return rebuildAutomaticRouteChannelsByModelPatternInternal(routeId, modelPattern, options, database);
  return commitPatternSync((tx) => rebuildAutomaticRouteChannelsByModelPatternInternal(routeId, modelPattern, options, tx));
}

async function rebuildAllPatternRouteChannelsInternal(
  options: RebuildPatternRouteOptions,
  tx: typeof db,
): Promise<PatternRouteChannelSyncResult> {
  const includedModelPatterns = (options.includeModelPatterns || [])
    .map((modelPattern) => modelPattern.trim())
    .filter(Boolean);
  const patternRoutes = (await tx.select().from(schema.tokenRoutes).all())
    .filter((route) => (
      route.enabled
      && isPatternGroupRoute(route)
      && (includedModelPatterns.length === 0
        || includedModelPatterns.some((modelPattern) => matchesModelPattern(modelPattern, route.modelPattern)))
    ));

  const result: PatternRouteChannelSyncResult = {
    rebuiltRoutes: 0,
    routeIds: [],
    removedChannels: 0,
    createdChannels: 0,
  };

  for (const route of patternRoutes) {
    const routeResult = await rebuildAutomaticRouteChannelsByModelPatternInternal(route.id, route.modelPattern, options, tx);
    result.rebuiltRoutes += 1;
    result.routeIds.push(route.id);
    result.removedChannels += routeResult.removedChannels;
    result.createdChannels += routeResult.createdChannels;
  }

  return result;
}

export async function rebuildAllPatternRouteChannels(
  options: RebuildPatternRouteOptions = {},
): Promise<PatternRouteChannelSyncResult> {
  return commitPatternSync((tx) => rebuildAllPatternRouteChannelsInternal(options, tx));
}

async function syncPatternRouteChannelsAfterAffectedRouteChangesInternal(
  input: SyncPatternRouteChannelsAfterAffectedRouteChangesInput,
  tx: typeof db,
): Promise<PatternRouteChannelSyncResult> {
  const affectedRouteIds = normalizeAffectedRouteIds(input.affectedRouteIds);
  const removedRoutes = input.removedRoutes || [];
  const removedExactModelPatterns = collectRemovedExactModelPatterns(removedRoutes);
  const hasRemovedExactSourceRoute = removedRoutes.some(isExactSourceRoute);
  const rebuildAllPatternRoutes = input.rebuildAllPatternRoutes === true;
  if (affectedRouteIds.length === 0 && !hasRemovedExactSourceRoute && !rebuildAllPatternRoutes) {
    return createEmptyPatternRouteChannelSyncResult();
  }

  let hasAffectedExactSourceRoute = false;
  const affectedExactModelPatterns: string[] = [];
  if (affectedRouteIds.length > 0) {
    const routes = await tx.select({
      id: schema.tokenRoutes.id,
      modelPattern: schema.tokenRoutes.modelPattern,
      routeMode: schema.tokenRoutes.routeMode,
    }).from(schema.tokenRoutes)
      .where(inArray(schema.tokenRoutes.id, affectedRouteIds))
      .all();

    hasAffectedExactSourceRoute = routes.some(isExactSourceRoute);
    for (const route of routes) {
      if (isExactSourceRoute(route)) affectedExactModelPatterns.push(route.modelPattern);
    }
  }

  if (!hasAffectedExactSourceRoute && !hasRemovedExactSourceRoute && !rebuildAllPatternRoutes) {
    return createEmptyPatternRouteChannelSyncResult();
  }

  await clearModelExclusions(affectedExactModelPatterns, tx);
  await persistModelExclusions(removedExactModelPatterns, tx);

  const rebuildOptions: RebuildPatternRouteOptions = {
    excludeExactModelPatterns: removedExactModelPatterns,
    includeModelPatterns: [...affectedExactModelPatterns, ...removedRoutes
      .filter(isExactSourceRoute)
      .map((route) => route.modelPattern)],
  };
  if (rebuildAllPatternRoutes) {
    delete rebuildOptions.includeModelPatterns;
  }
  return rebuildAllPatternRouteChannelsInternal(rebuildOptions, tx);
}

export async function syncPatternRouteChannelsAfterAffectedRouteChanges(
  input: SyncPatternRouteChannelsAfterAffectedRouteChangesInput = {},
): Promise<PatternRouteChannelSyncResult> {
  return commitPatternSync((tx) => syncPatternRouteChannelsAfterAffectedRouteChangesInternal(input, tx));
}

async function commitPatternSync(operation: (tx: typeof db) => Promise<PatternRouteChannelSyncResult>) {
  const result: PatternRouteChannelSyncResult = await withPatternRouteMutation(() => db.transaction(operation));
  if (result.removedChannels || result.createdChannels) invalidateTokenRouterCache();
  return result;
}
