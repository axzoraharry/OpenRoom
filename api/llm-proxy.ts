/**
 * LLM API proxy for static hosting (e.g. Vercel).
 *
 * In local dev, Vite's `llm-proxy` middleware serves /api/llm-proxy so the browser
 * can reach LLM providers that block CORS (Anthropic, etc.). A static production
 * build has no such middleware, so this serverless function provides the same
 * behaviour: it forwards the request to the URL in the `X-LLM-Target-URL` header.
 *
 * Safety: only public http(s) hosts are allowed (no localhost / private / link-local
 * addresses), redirects are not followed, and hop-by-hop headers are stripped.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export const config = { maxDuration: 60 };

const SKIP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'accept-encoding',
  'x-llm-target-url',
  'cookie',
  'origin',
  'referer',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'forwarded',
]);

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function isPrivateIp(ip: string): boolean {
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  if (isIP(v) === 4) {
    const [a, b] = v.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  return (
    v === '::' ||
    v === '::1' ||
    v.startsWith('fc') ||
    v.startsWith('fd') ||
    v.startsWith('fe8') ||
    v.startsWith('fe9') ||
    v.startsWith('fea') ||
    v.startsWith('feb')
  );
}

async function validateTarget(raw: string): Promise<URL | string> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'Invalid X-LLM-Target-URL';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'Only http(s) targets allowed';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return 'Local targets are not allowed';
  }
  try {
    const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
    if (addrs.some((a) => isPrivateIp(a.address))) return 'Private network targets are not allowed';
  } catch {
    return 'Could not resolve target host';
  }
  return url;
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204 });

  const targetRaw = req.headers.get('x-llm-target-url');
  if (!targetRaw) return json(400, { error: 'Missing X-LLM-Target-URL header' });

  const target = await validateTarget(targetRaw);
  if (typeof target === 'string') return json(400, { error: target });

  const headers = new Headers();
  req.headers.forEach((val, key) => {
    const k = key.toLowerCase();
    if (SKIP_REQUEST_HEADERS.has(k) || k.startsWith('x-vercel-')) return;
    if (k.startsWith('x-custom-')) {
      headers.set(k.slice('x-custom-'.length), val);
    } else {
      headers.set(k, val);
    }
  });

  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  try {
    const upstream = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? await req.arrayBuffer() : undefined,
      redirect: 'manual',
    });
    const respHeaders = new Headers();
    const ct = upstream.headers.get('content-type');
    if (ct) respHeaders.set('Content-Type', ct);
    respHeaders.set('Cache-Control', 'no-store');
    return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
  } catch (err) {
    return json(502, { error: err instanceof Error ? err.message : String(err) });
  }
}
