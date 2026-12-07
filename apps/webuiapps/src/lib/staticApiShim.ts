/**
 * Browser fallback for the dev-server APIs.
 *
 * OpenRoom's storage (session files, chat history, memories, characters, mods,
 * LLM config) is persisted through small HTTP endpoints that only exist inside the
 * Vite dev/preview server (`/api/session-data`, `/api/characters`, ...). When the
 * production build is hosted as a static site, those endpoints return the SPA
 * index.html (or 404), so nothing is saved.
 *
 * This shim wraps window.fetch. For those endpoints it first asks the server; if the
 * server does not answer with the API's JSON, it serves the request from the
 * browser instead (IndexedDB for session files, localStorage for small configs),
 * mirroring the dev-server semantics.
 */

const DB_NAME = 'openroom-static-api';
const STORE = 'files';

interface StoredFile {
  path: string;
  data: ArrayBuffer;
  contentType: string;
}

const BINARY_MIMES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  webm: 'video/webm',
};

const JSON_CONFIG_APIS: Record<string, string> = {
  '/api/llm-config': 'openroom-static:llm-config',
  '/api/characters': 'openroom-static:characters',
  '/api/mods': 'openroom-static:mods',
};

let dbPromise: Promise<IDBDatabase> | null = null;
function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains(STORE)) {
        r.result.createObjectStore(STORE, { keyPath: 'path' });
      }
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbPromise;
}

function reqToPromise<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function dbGet(path: string): Promise<StoredFile | undefined> {
  const db = await openDB();
  return reqToPromise(db.transaction(STORE, 'readonly').objectStore(STORE).get(path));
}

async function dbPut(file: StoredFile): Promise<void> {
  const db = await openDB();
  await reqToPromise(db.transaction(STORE, 'readwrite').objectStore(STORE).put(file));
}

async function dbDelete(path: string): Promise<void> {
  const db = await openDB();
  await reqToPromise(db.transaction(STORE, 'readwrite').objectStore(STORE).delete(path));
}

async function dbAll(): Promise<StoredFile[]> {
  const db = await openDB();
  return reqToPromise(db.transaction(STORE, 'readonly').objectStore(STORE).getAll());
}

function sanitize(relPath: string): string {
  return relPath.replace(/[^a-zA-Z0-9_\-./]/g, '_').replace(/\.\./g, '');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function handleSessionData(
  url: URL,
  method: string,
  body: ArrayBuffer | null,
  contentType: string,
) {
  const relPath = url.searchParams.get('path') || '';
  const action = url.searchParams.get('action') || '';
  if (!relPath) return jsonResponse({ error: 'Missing path parameter' }, 400);
  const safePath = sanitize(relPath).replace(/^\/+|\/+$/g, '');

  if (action === 'list' && method === 'GET') {
    const all = await dbAll();
    const prefix = safePath ? `${safePath}/` : '';
    const children = new Map<string, { path: string; type: number; size: number }>();
    let dirExists = safePath === '';
    for (const f of all) {
      if (!f.path.startsWith(prefix)) continue;
      dirExists = true;
      const rest = f.path.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash === -1) {
        children.set(rest, { path: prefix + rest, type: 0, size: f.data.byteLength });
      } else {
        const dir = rest.slice(0, slash);
        if (!children.has(dir)) children.set(dir, { path: prefix + dir, type: 1, size: 0 });
      }
    }
    return jsonResponse({ files: [...children.values()], not_exists: !dirExists });
  }

  if (method === 'GET') {
    const f = await dbGet(safePath);
    if (!f)
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    const ext = safePath.split('.').pop()?.toLowerCase() || '';
    const mime = BINARY_MIMES[ext] || f.contentType || 'application/octet-stream';
    return new Response(f.data, { status: 200, headers: { 'Content-Type': mime } });
  }

  if (method === 'POST') {
    await dbPut({ path: safePath, data: body ?? new ArrayBuffer(0), contentType });
    return jsonResponse({ ok: true });
  }

  if (method === 'DELETE') {
    await dbDelete(safePath);
    return jsonResponse({ ok: true });
  }

  return jsonResponse({ error: 'Method not allowed' }, 405);
}

async function handleSessionReset(url: URL, method: string) {
  if (method !== 'DELETE') return jsonResponse({ error: 'Method not allowed' }, 405);
  const relPath = url.searchParams.get('path') || '';
  if (!relPath) return jsonResponse({ error: 'Missing path parameter' }, 400);
  const safePath = sanitize(relPath).replace(/^\/+|\/+$/g, '');
  const all = await dbAll();
  await Promise.all(
    all
      .filter((f) => f.path === safePath || f.path.startsWith(`${safePath}/`))
      .map((f) => dbDelete(f.path)),
  );
  return jsonResponse({ ok: true });
}

function handleJsonConfig(storageKey: string, method: string, body: ArrayBuffer | null) {
  if (method === 'GET') {
    const raw = localStorage.getItem(storageKey);
    return new Response(raw ?? '{}', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (method === 'POST') {
    const text = body ? new TextDecoder().decode(body) : '';
    try {
      JSON.parse(text);
    } catch {
      return jsonResponse({ error: 'Invalid JSON' }, 500);
    }
    localStorage.setItem(storageKey, text);
    return jsonResponse({ ok: true });
  }
  return jsonResponse({ error: 'Method not allowed' }, 405);
}

type Mode = 'unknown' | 'server' | 'browser';
let mode: Mode = 'unknown';
let probe: Promise<Mode> | null = null;

function looksLikeApi(res: Response): boolean {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  return res.ok && ct.includes('application/json');
}

async function detectMode(originalFetch: typeof fetch): Promise<Mode> {
  if (mode !== 'unknown') return mode;
  if (!probe) {
    probe = originalFetch('/api/llm-config', { method: 'GET', cache: 'no-store' })
      .then(async (res) => {
        if (!looksLikeApi(res)) return 'browser' as Mode;
        try {
          await res.clone().json();
          return 'server' as Mode;
        } catch {
          return 'browser' as Mode;
        }
      })
      .catch(() => 'browser' as Mode)
      .then((m) => {
        mode = m;
        if (m === 'browser')
          console.info('[OpenRoom] No dev-server API detected; using browser storage');
        return m;
      });
  }
  return probe;
}

export function installStaticApiShim(): void {
  if (
    typeof window === 'undefined' ||
    (window as unknown as { __openroomShim?: boolean }).__openroomShim
  )
    return;
  (window as unknown as { __openroomShim?: boolean }).__openroomShim = true;
  const originalFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let url: URL;
    try {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      url = new URL(raw, window.location.href);
    } catch {
      return originalFetch(input, init);
    }
    const isStorageApi =
      url.origin === window.location.origin &&
      (url.pathname === '/api/session-data' ||
        url.pathname === '/api/session-reset' ||
        url.pathname in JSON_CONFIG_APIS);
    if (!isStorageApi) return originalFetch(input, init);

    const m = await detectMode(originalFetch);
    if (m === 'server') return originalFetch(input, init);

    const request = input instanceof Request ? input : null;
    const method = (init?.method || request?.method || 'GET').toUpperCase();
    let body: ArrayBuffer | null = null;
    if (init?.body !== null && init?.body !== undefined) {
      body = await new Response(init.body as BodyInit).arrayBuffer();
    } else if (request && method !== 'GET' && method !== 'HEAD') {
      body = await request.clone().arrayBuffer();
    }
    const contentType =
      new Headers(init?.headers || request?.headers || undefined).get('content-type') || '';

    try {
      if (url.pathname === '/api/session-data') {
        return await handleSessionData(url, method, body, contentType);
      }
      if (url.pathname === '/api/session-reset') {
        return await handleSessionReset(url, method);
      }
      return handleJsonConfig(JSON_CONFIG_APIS[url.pathname], method, body);
    } catch (err) {
      console.warn('[OpenRoom] browser storage failed:', err);
      return jsonResponse({ error: String(err) }, 500);
    }
  };
}
