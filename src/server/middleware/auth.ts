import type { IncomingMessage } from 'node:http';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { getRequestClientIp, isIpAllowed } from './clientIp.js';
import { createRateLimitCheck } from './requestRateLimit.js';
import { config } from '../config.js';
import { authorizeDownstreamToken, consumeManagedKeyRequest } from '../services/downstreamApiKeyService.js';
import { EMPTY_DOWNSTREAM_ROUTING_POLICY, type DownstreamRoutingPolicy } from '../services/downstreamPolicyTypes.js';

export interface ProxyAuthContext {
  token: string;
  source: 'managed' | 'global';
  keyId: number | null;
  keyName: string;
  policy: DownstreamRoutingPolicy;
}

export interface ProxyResourceOwner {
  ownerType: 'managed_key' | 'global_proxy_token';
  ownerId: string;
}

const proxyAuthContextByRequest = new WeakMap<FastifyRequest, ProxyAuthContext>();

export { extractClientIp, findInvalidIpAllowlistEntries, isIpAllowed } from './clientIp.js';

const checkAdminFailures = createRateLimitCheck({ bucket: 'admin-auth', max: 60, windowMs: 60_000 });
const checkProxyFailures = createRateLimitCheck({ bucket: 'proxy-auth', max: 120, windowMs: 60_000 });

export async function authMiddleware(request: FastifyRequest, reply: FastifyReply) {
  const clientIp = getRequestClientIp(request);
  if (!isIpAllowed(clientIp, config.adminIpAllowlist)) {
    reply.code(403).send({ error: 'IP not allowed' });
    return;
  }

  const token = request.headers.authorization?.replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    reply.code(401).send({ error: 'Missing Authorization header' });
    return;
  }
  const limit = checkAdminFailures(clientIp);
  if (!limit.allowed) {
    reply.code(429).header('retry-after', String(limit.retryAfterSec)).send({ error: 'Too many authentication attempts' });
    return;
  }
  if (token !== config.authToken) {
    limit.record();
    reply.code(403).send({ error: 'Invalid token' });
  }
}

export async function authorizeProxyRequest(request: FastifyRequest | IncomingMessage, token: string) {
  if (!token.trim()) {
    return {
      ok: false, statusCode: 401,
      error: 'Missing Authorization, x-api-key, x-goog-api-key, or key query parameter',
    } as const;
  }
  const limit = checkProxyFailures(getRequestClientIp(request));
  if (!limit.allowed) {
    return {
      ok: false, statusCode: 429, error: 'Too many authentication attempts', retryAfterSec: limit.retryAfterSec,
    } as const;
  }
  const result = await authorizeDownstreamToken(token);
  if (!result.ok && result.reason === 'invalid') limit.record();
  return result;
}

export async function proxyAuthMiddleware(request: FastifyRequest, reply: FastifyReply) {
  const auth = typeof request.headers.authorization === 'string'
    ? request.headers.authorization
    : '';
  const apiKeyHeader = typeof request.headers['x-api-key'] === 'string'
    ? request.headers['x-api-key']
    : '';
  const googApiKeyHeader = typeof request.headers['x-goog-api-key'] === 'string'
    ? request.headers['x-goog-api-key']
    : '';
  const queryKey = (
    request.query
    && typeof request.query === 'object'
    && typeof (request.query as Record<string, unknown>).key === 'string'
  )
    ? String((request.query as Record<string, unknown>).key).trim()
    : '';
  const token = auth
    ? auth.replace(/^Bearer\s+/i, '').trim()
    : (apiKeyHeader.trim() || googApiKeyHeader.trim() || queryKey);

  const authResult = await authorizeProxyRequest(request, token);
  if (!authResult.ok) {
    if ('retryAfterSec' in authResult) reply.header('retry-after', String(authResult.retryAfterSec));
    reply.code(authResult.statusCode).send({ error: authResult.error });
    return;
  }

  if (authResult.source === 'managed' && authResult.key) {
    await consumeManagedKeyRequest(authResult.key.id);
  }

  proxyAuthContextByRequest.set(request, {
    token: authResult.token,
    source: authResult.source,
    keyId: authResult.key?.id ?? null,
    keyName: authResult.key?.name || 'global',
    policy: authResult.policy || EMPTY_DOWNSTREAM_ROUTING_POLICY,
  });
}

export function getProxyAuthContext(request: FastifyRequest): ProxyAuthContext | null {
  return proxyAuthContextByRequest.get(request) || null;
}

export function getProxyResourceOwner(request: FastifyRequest): ProxyResourceOwner | null {
  const auth = getProxyAuthContext(request);
  if (!auth) return null;

  if (auth.source === 'managed') {
    return {
      ownerType: 'managed_key',
      ownerId: auth.keyId === null ? auth.token : String(auth.keyId),
    };
  }

  return {
    ownerType: 'global_proxy_token',
    ownerId: 'global',
  };
}
