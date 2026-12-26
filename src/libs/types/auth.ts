export interface JwtIdentity {
  _id: string;
  jti: string;
  av: number;
  exp: number;
}

export function memberAuthVersion(value: unknown): number {
  // Existing documents with no version are version zero; malformed stored versions fail closed.
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error('Invalid authentication version');
  return value as number;
}
