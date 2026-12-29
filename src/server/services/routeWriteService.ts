import { eq, inArray } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { requireInsertedRowId } from '../db/insertHelpers.js';
import { normalizeTokenRouteMode as normalizeRouteMode } from '../../shared/tokenRouteContract.js';
import { isExactTokenRouteModelPattern as isExactModelPattern } from '../../shared/tokenRoutePatterns.js';
import { DEFAULT_ROUTE_ROUTING_STRATEGY, normalizeRouteRoutingStrategy, type RouteRoutingStrategy } from './routeRoutingStrategy.js';
import { populateRouteChannelsByModelPattern, rebuildAutomaticRouteChannelsByModelPattern } from './patternRouteChannelSyncService.js';

async function replaceRouteSourceRouteIds(tx: typeof db, routeId: number, sourceRouteIds: number[]): Promise<void> {
  await tx.delete(schema.routeGroupSources).where(eq(schema.routeGroupSources.groupRouteId, routeId)).run();
  if (sourceRouteIds.length === 0) return;
  await tx.insert(schema.routeGroupSources).values(
    sourceRouteIds.map((sourceRouteId) => ({
      groupRouteId: routeId,
      sourceRouteId,
    })),
  ).run();
}

async function syncExplicitGroupSourceRouteStrategies(tx: typeof db, input: {
  groupRouteId: number;
  sourceRouteIds: number[];
  targetStrategy: RouteRoutingStrategy;
  previousStrategy?: RouteRoutingStrategy | null;
}): Promise<number[]> {
  const normalizedSourceRouteIds = Array.from(new Set(
    input.sourceRouteIds.filter((routeId): routeId is number => Number.isFinite(routeId) && routeId > 0),
  ));
  if (normalizedSourceRouteIds.length === 0) return [];

  const [sourceRoutes, sourceGroupRows] = await Promise.all([
    tx.select().from(schema.tokenRoutes)
      .where(inArray(schema.tokenRoutes.id, normalizedSourceRouteIds))
      .all(),
    tx.select({
      groupRouteId: schema.routeGroupSources.groupRouteId,
      sourceRouteId: schema.routeGroupSources.sourceRouteId,
    }).from(schema.routeGroupSources)
      .where(inArray(schema.routeGroupSources.sourceRouteId, normalizedSourceRouteIds))
      .all(),
  ]);

  const otherGroupRefsBySourceRouteId = new Map<number, Set<number>>();
  for (const row of sourceGroupRows) {
    if (row.groupRouteId === input.groupRouteId) continue;
    if (!otherGroupRefsBySourceRouteId.has(row.sourceRouteId)) {
      otherGroupRefsBySourceRouteId.set(row.sourceRouteId, new Set());
    }
    otherGroupRefsBySourceRouteId.get(row.sourceRouteId)!.add(row.groupRouteId);
  }

  const previousStrategy = input.previousStrategy
    ? normalizeRouteRoutingStrategy(input.previousStrategy)
    : null;
  const updatableRouteIds: number[] = [];
  for (const route of sourceRoutes) {
    if (normalizeRouteMode(route.routeMode) === 'explicit_group') continue;
    if (!isExactModelPattern(route.modelPattern)) continue;
    if ((otherGroupRefsBySourceRouteId.get(route.id)?.size || 0) > 0) continue;

    const currentStrategy = normalizeRouteRoutingStrategy(route.routingStrategy);
    const shouldSync = (
      currentStrategy === DEFAULT_ROUTE_ROUTING_STRATEGY
      || currentStrategy === input.targetStrategy
      || (previousStrategy !== null && currentStrategy === previousStrategy)
    );
    if (!shouldSync) continue;
    if (currentStrategy === input.targetStrategy) continue;
    updatableRouteIds.push(route.id);
  }

  if (updatableRouteIds.length === 0) return [];

  await tx.update(schema.tokenRoutes).set({
    routingStrategy: input.targetStrategy,
    updatedAt: new Date().toISOString(),
  }).where(inArray(schema.tokenRoutes.id, updatableRouteIds)).run();

  return updatableRouteIds;
}

type RouteWrite = {
  group?: {
    sourceRouteIds: number[];
    targetStrategy: RouteRoutingStrategy;
    previousStrategy?: RouteRoutingStrategy;
    replaceSources: boolean;
  };
  populatePattern?: string;
} & (
  | { id?: never; values: typeof schema.tokenRoutes.$inferInsert }
  | { id: number; values: Partial<typeof schema.tokenRoutes.$inferInsert> }
);

// 主路由、来源关系和该路由自己的通道必须在同一次提交中可见。
export async function saveRoute(input: RouteWrite): Promise<{ routeId: number; synced: number[] }> {
  return db.transaction(async (tx: typeof db) => {
    let routeId: number;
    if (input.id === undefined) {
      const result = await tx.insert(schema.tokenRoutes).values(input.values).run();
      routeId = requireInsertedRowId(result, '创建路由失败');
    } else {
      routeId = input.id;
      await tx.update(schema.tokenRoutes).set(input.values).where(eq(schema.tokenRoutes.id, routeId)).run();
    }
    const { group, populatePattern } = input;
    if (group) {
      if (group.replaceSources) await replaceRouteSourceRouteIds(tx, routeId, group.sourceRouteIds);
      const synced = await syncExplicitGroupSourceRouteStrategies(tx, { groupRouteId: routeId, ...group });
      return { routeId, synced };
    }
    if (populatePattern !== undefined) {
      if (input.id === undefined) await populateRouteChannelsByModelPattern(routeId, populatePattern, {}, tx);
      else await rebuildAutomaticRouteChannelsByModelPattern(routeId, populatePattern, {}, tx);
    }
    return { routeId, synced: [] };
  });
}
