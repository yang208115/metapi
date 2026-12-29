export function asFiniteNumber(value: unknown): number | undefined;
export function asFiniteNumber(value: unknown, fallback: null): number | null;
export function asFiniteNumber(value: unknown, fallback: number): number;
export function asFiniteNumber(value: unknown, fallback?: number | null): number | null | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function parseFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return asFiniteNumber(Number(value));
  return asFiniteNumber(value);
}

export function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function roundNonNegativeInteger(value: unknown): number {
  return Math.max(0, Math.round(coerceFiniteNumber(value)));
}

export function truncateNonNegativeInteger(value: unknown): number {
  return Math.max(0, Math.trunc(coerceFiniteNumber(value)));
}

export function truncatePositiveNumberOrNull(value: unknown): number | null {
  const numberValue = asFiniteNumber(value, null);
  if (numberValue === null || numberValue <= 0) return null;
  return Math.trunc(numberValue);
}

export function coerceFiniteNumber(value: unknown, fallback = 0): number {
  return asFiniteNumber(typeof value === 'number' ? value : Number(value), fallback);
}
