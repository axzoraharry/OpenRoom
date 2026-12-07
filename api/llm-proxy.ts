/**
 * LLM API proxy for static hosting (e.g. Vercel).
 *
 * In local dev, Vite's `llm-proxy` middleware serves /api/llm-proxy so the browser
 * can reach LLM providers that block CORS (Anthropic, etc.). A static production
 * build has no such middleware, so this serverless function provides the same
 * behaviour: it forwards the request to the URL in the `X-LLM-Target-URL` header.
 *
 * Uses the classic Node.js (req, res) handler signature, which Vercel Functions use.
 *
 * Safety: only public http(s) hosts are allowed (no localhost / private / link-local
 * addresses) and hop-by-hop / platform headers are stripped.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';

export const config = { maxDuration: 60 };

const SKIP_REQUEST_HEADERS = [
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'accept-encoding',
  'x-llm-target-url',
  'cookie',
  'origin',
  'referer',
  'forwarded',
];

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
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

function readBody(req: IncomingMessage): Promise<Buffer> {
  const parsed = (req as IncomingMessage & { body?: unknown }).body;
  if (parsed !== undefined && parsed !== null) {
    // Vercel may pre-parse JSON bodies
    if (Buffer.isBuffer(parsed)) return Promise.resolve(parsed);
    if (typeof parsed === 'string') return Promise.resolve(Buffer.from(parsed));
    return Promise.resolve(Buffer.from(JSON.stringify(parsed)));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const rawTarget = req.headers['x-llm-target-url'];
  const targetRaw = Array.isArray(rawTarget) ? rawTarget[0] : rawTarget;
  if (!targetRaw) {
    sendJson(res, 400, { error: 'Missing X-LLM-Target-URL header' });
    return;
  }

  const target = await validateTarget(targetRaw);
  if (typeof target === 'string') {
    sendJson(res, 400, { error: target });
    return;
  }

  const headers: Record<string, string> = {};
  for (const [key, val] of Object.entries(req.headers)) {
    const k = key.toLowerCase();
    if (typeof val !== 'string') continue;
    if (
      SKIP_REQUEST_HEADERS.includes(k) ||
      k.startsWith('x-vercel-') ||
      k.startsWith('x-forwarded-')
    ) {
      continue;
    }
    if (k.startsWith('x-custom-')) {
      headers[k.slice('x-custom-'.length)] = val;
    } else {
      headers[k] = val;
    }
  }

  const hasBody = method !== 'GET' && method !== 'HEAD';
  try {
    const body = hasBody ? await readBody(req) : undefined;
    const upstream = await fetch(target, {
      method,
      headers,
      body: body && body.length > 0 ? body : undefined,
      redirect: 'manual',
    });
    const ct = upstream.headers.get('content-type');
    res.writeHead(upstream.status, {
      'Content-Type': ct || 'application/json',
      'Cache-Control': 'no-store',
    });
    if (upstream.body) {
      Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream).pipe(res);
    } else {
      res.end(Buffer.from(await upstream.arrayBuffer()));
    }
  } catch (err) {
    sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
  }
}
