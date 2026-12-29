import { fetch, type RequestInit as UndiciRequestInit } from 'undici';
import { withSiteProxyRequestInit } from '../siteProxy.js';

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';

export function buildNewApiCookieCandidates(token: string): string[] {
  const trimmed = (token || '').trim();
  if (!trimmed) return [];

  const raw = trimmed.startsWith('Bearer ') ? trimmed.slice(7).trim() : trimmed;
  const candidates: string[] = [];

  if (raw.includes('=')) {
    candidates.push(raw);
  }

  candidates.push(`session=${raw}`);
  candidates.push(`token=${raw}`);

  return Array.from(new Set(candidates));
}

// Legacy pricing and usage endpoints must return JSON. Never evaluate challenge pages.
export async function fetchNewApiJson(
  url: string,
  options: Pick<UndiciRequestInit, 'signal'> & { headers: Record<string, string> },
): Promise<unknown> {
  const init = await withSiteProxyRequestInit(url, {
    method: 'GET',
    signal: options.signal,
    headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT, ...options.headers },
    redirect: 'error',
  });
  const response = await fetch(url, init);
  return response.json().catch(() => null);
}
