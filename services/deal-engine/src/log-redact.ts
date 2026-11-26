/**
 * The request log never holds an invitation token (invite by email, D9): the engine logs every request's URL, and a
 * token there is a live credential to anyone who reads the logs. The invitation routes take the token in the body,
 * and this is defence in depth for every route, matched or not: the path segment after '/invite/' and any `token`
 * query parameter are written as '[redacted]'.
 */

const REDACTED = '[redacted]';

export function redactUrl(url: string | undefined | null): string {
  if (!url) return '';
  const q = url.indexOf('?');
  const path = q < 0 ? url : url.slice(0, q);
  const query = q < 0 ? '' : url.slice(q + 1);
  const safePath = path.replace(/\/invite\/[^/]+/gi, `/invite/${REDACTED}`);
  if (q < 0) return safePath;
  const safeQuery = query.split('&').map((pair) => {
    const eq = pair.indexOf('=');
    const key = eq < 0 ? pair : pair.slice(0, eq);
    let name = key;
    try { name = decodeURIComponent(key); } catch { /* keep it raw */ }
    return name.toLowerCase() === 'token' ? `${key}=${REDACTED}` : pair;
  }).join('&');
  return `${safePath}?${safeQuery}`;
}

/** Fastify's default `req` serializer (method, url, hostname, remote address and port), with the URL redacted. */
export function requestLogSerializer(req: {
  method?: string; url?: string; hostname?: string; ip?: string; socket?: { remotePort?: number } | null;
}) {
  return {
    method: req.method, url: redactUrl(req.url), hostname: req.hostname,
    remoteAddress: req.ip, remotePort: req.socket?.remotePort,
  };
}

/**
 * Fastify's own 404 logs "Route GET:<url> not found" and answers it with the raw URL. This one says the same with the
 * URL redacted, so a token in an unknown path (an old link, a retired route) is not logged or echoed either.
 */
export function redactedNotFound(req: any, reply: any) {
  const message = `Route ${req.method}:${redactUrl(req.url)} not found`;
  req.log.info(message);
  return reply.code(404).send({ message, error: 'Not Found', statusCode: 404 });
}

/** The engine's Fastify logger options (server.ts). */
export const LOGGER_OPTIONS = { serializers: { req: requestLogSerializer } };
