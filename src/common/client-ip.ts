/**
 * The visitor's real IP. nginx sets X-Real-IP to the connecting address, so it
 * cannot be faked by the client (unlike the first X-Forwarded-For entry).
 */
export function normalizeIp(value: unknown): string {
  let ip = String(value ?? '').trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip.slice(0, 64);
}

type Headers = Record<string, string | string[] | undefined>;

export function ipFromHeaders(headers: Headers | undefined, fallback?: string | null): string {
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || '';
  const real = normalizeIp(first(headers?.['x-real-ip']));
  if (real) return real;
  // nginx appends the real address last; earlier entries come from the client.
  const forwarded = first(headers?.['x-forwarded-for']).split(',').map((part) => part.trim()).filter(Boolean);
  const last = normalizeIp(forwarded[forwarded.length - 1]);
  return last || normalizeIp(fallback) || 'unknown';
}

export function clientIp(request: { headers?: Headers; ip?: string; socket?: { remoteAddress?: string } }): string {
  return ipFromHeaders(request.headers, request.ip || request.socket?.remoteAddress);
}
