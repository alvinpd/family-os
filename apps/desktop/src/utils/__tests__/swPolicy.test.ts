import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SHELL_CACHE_PREFIX,
  cleanupDevServiceWorkers,
  type CacheStorageLike,
  type ServiceWorkerContainerLike,
} from '../serviceWorker';

const SW_ORIGIN = 'http://localhost:1420';
const SW_PATH = path.resolve(__dirname, '../../../public/sw.js');
const SW_SOURCE = fs.readFileSync(SW_PATH, 'utf8');

interface MockResponse {
  status: number;
  ok: boolean;
  body: string;
  clone(): MockResponse;
}

function createResponse(body: string, status = 200): MockResponse {
  const response: MockResponse = {
    status,
    ok: status >= 200 && status < 300,
    body,
    clone: () => createResponse(body, status),
  };
  return response;
}

interface MockRequest {
  url: string;
  method: string;
  mode: string;
}

function normalizeUrl(input: string | MockRequest): string {
  const raw = typeof input === 'string' ? input : input.url;
  return new URL(raw, SW_ORIGIN).href;
}

class MockCache {
  readonly entries = new Map<string, MockResponse>();
  readonly addAllCalls: string[][] = [];

  constructor(private readonly fetcher: (url: string) => Promise<MockResponse>) {}

  async addAll(requests: string[]): Promise<void> {
    this.addAllCalls.push([...requests]);
    for (const req of requests) {
      const url = normalizeUrl(req);
      const res = await this.fetcher(url);
      if (!res.ok) {
        throw new Error(`Request failed for ${url}: ${res.status}`);
      }
      this.entries.set(url, res.clone());
    }
  }

  async put(request: string | MockRequest, response: MockResponse): Promise<void> {
    this.entries.set(normalizeUrl(request), response.clone());
  }

  async match(request: string | MockRequest): Promise<MockResponse | undefined> {
    const found = this.entries.get(normalizeUrl(request));
    return found ? found.clone() : undefined;
  }
}

class MockCacheStorage {
  readonly stores = new Map<string, MockCache>();

  constructor(private readonly fetcher: (url: string) => Promise<MockResponse>) {}

  async open(name: string): Promise<MockCache> {
    let cache = this.stores.get(name);
    if (!cache) {
      cache = new MockCache(this.fetcher);
      this.stores.set(name, cache);
    }
    return cache;
  }

  async keys(): Promise<string[]> {
    return Array.from(this.stores.keys());
  }

  async delete(name: string): Promise<boolean> {
    return this.stores.delete(name);
  }

  async match(request: string | MockRequest): Promise<MockResponse | undefined> {
    for (const cache of this.stores.values()) {
      const found = await cache.match(request);
      if (found) return found;
    }
    return undefined;
  }

  seed(cacheName: string, url: string, response: MockResponse): void {
    let cache = this.stores.get(cacheName);
    if (!cache) {
      cache = new MockCache(this.fetcher);
      this.stores.set(cacheName, cache);
    }
    cache.entries.set(normalizeUrl(url), response.clone());
  }
}

function createServiceWorkerHarness(
  fetchImpl?: (input: string | MockRequest) => Promise<MockResponse>
) {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const skipWaiting = vi.fn(async () => undefined);
  const claim = vi.fn(async () => undefined);
  const fetchMock = vi.fn(
    fetchImpl ??
      (async (input: string | MockRequest) => createResponse(`network:${normalizeUrl(input)}`))
  );
  const caches = new MockCacheStorage((url) => fetchMock(url));

  const selfObj = {
    location: { origin: SW_ORIGIN },
    skipWaiting,
    clients: { claim },
    addEventListener(type: string, listener: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
  };

  const context = vm.createContext({
    self: selfObj,
    caches,
    fetch: fetchMock,
    URL,
    Set,
    Promise,
  });

  vm.runInContext(SW_SOURCE, context, { filename: SW_PATH });

  async function dispatchLifecycle(type: 'install' | 'activate'): Promise<void> {
    const handlers = listeners.get(type) ?? [];
    const waitUntilPromises: Array<Promise<unknown>> = [];
    for (const handler of handlers) {
      handler({
        waitUntil(promise: Promise<unknown>) {
          waitUntilPromises.push(Promise.resolve(promise));
        },
      });
    }
    await Promise.all(waitUntilPromises);
  }

  async function dispatchFetch(
    pathOrUrl: string,
    options: { method?: string; mode?: string } = {}
  ): Promise<{ responded: boolean; response?: MockResponse }> {
    const handlers = listeners.get('fetch') ?? [];
    const request: MockRequest = {
      url: new URL(pathOrUrl, SW_ORIGIN).href,
      method: options.method ?? 'GET',
      mode: options.mode ?? 'cors',
    };

    let responsePromise: Promise<MockResponse> | undefined;
    const waitUntilPromises: Array<Promise<unknown>> = [];
    const event = {
      request,
      respondWith(promise: Promise<MockResponse>) {
        responsePromise = Promise.resolve(promise);
      },
      waitUntil(promise: Promise<unknown>) {
        waitUntilPromises.push(Promise.resolve(promise));
      },
    };

    for (const handler of handlers) {
      handler(event);
    }

    if (!responsePromise) {
      await Promise.all(waitUntilPromises);
      return { responded: false };
    }

    try {
      const response = await responsePromise;
      return { responded: true, response };
    } finally {
      await Promise.all(waitUntilPromises);
    }
  }

  return {
    caches,
    fetchMock,
    skipWaiting,
    claim,
    dispatchLifecycle,
    dispatchFetch,
  };
}

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

function stubGlobal(name: 'window' | 'navigator', value: unknown): void {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value,
  });
}

afterEach(() => {
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
  } else {
    delete (globalThis as { window?: unknown }).window;
  }

  if (originalNavigatorDescriptor) {
    Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
  } else {
    delete (globalThis as { navigator?: unknown }).navigator;
  }
});

describe('public/sw.js lifecycle & fetch policy', () => {
  it('installs family-os-shell-v3, pre-caches shell assets, and calls skipWaiting()', async () => {
    const sw = createServiceWorkerHarness();
    await sw.dispatchLifecycle('install');

    expect(await sw.caches.keys()).toEqual(['family-os-shell-v3']);
    const shellCache = sw.caches.stores.get('family-os-shell-v3');
    expect(shellCache?.addAllCalls).toEqual([
      ['/', '/mobile', '/manifest.webmanifest', '/icon.svg'],
    ]);
    expect(sw.skipWaiting).toHaveBeenCalledTimes(1);
  });

  it('deletes stale family-os-shell-v2 and older caches during activate and calls clients.claim()', async () => {
    const sw = createServiceWorkerHarness();
    sw.caches.seed('family-os-shell-v1', '/', createResponse('v1'));
    sw.caches.seed('family-os-shell-v2', '/src/App.tsx', createResponse('stale-tsx'));
    sw.caches.seed('family-os-shell-v3', '/icon.svg', createResponse('svg'));

    await sw.dispatchLifecycle('activate');

    expect(await sw.caches.keys()).toEqual(['family-os-shell-v3']);
    expect(sw.claim).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['POST /api/spaces', '/api/spaces', { method: 'POST' }],
    ['PUT /assets/app.js', '/assets/app.js', { method: 'PUT' }],
    ['DELETE /assets/app.js', '/assets/app.js', { method: 'DELETE' }],
    ['cross-origin asset', 'https://example.com/assets/app.js', {}],
    ['cross-origin hub API', 'http://127.0.0.1:8787/api/health', {}],
    ['/api/spaces', '/api/spaces', {}],
    ['/ws', '/ws', {}],
    ['/ws with token', '/ws?token=abc', {}],
    ['/src/main.tsx', '/src/main.tsx', {}],
    ['/src/App.tsx', '/src/App.tsx', {}],
    ['/@vite/client', '/@vite/client', {}],
    ['/@vite/env', '/@vite/env', {}],
    ['/@fs path', '/@fs/C:/repo/file.ts', {}],
    ['/@react-refresh', '/@react-refresh', {}],
    ['/node_modules/.vite/deps/react.js', '/node_modules/.vite/deps/react.js', {}],
    ['?t= cache-buster on asset', '/assets/index-abc.js?t=123', {}],
    ['?v= cache-buster on asset', '/assets/index-abc.js?v=abc', {}],
    ['?import&t= query string', '/styles.css?import&t=456', {}],
    ['?a=1&v=2 query string', '/chunk.js?a=1&v=2', {}],
    ['/?t=1 navigation', '/?t=1', { mode: 'navigate' }],
    ['/?v=2 navigation', '/?v=2', { mode: 'navigate' }],
  ])('bypasses %s without calling respondWith or fetch', async (_label, target, opts) => {
    const sw = createServiceWorkerHarness();
    const result = await sw.dispatchFetch(target, opts);

    expect(result.responded).toBe(false);
    expect(sw.fetchMock).not.toHaveBeenCalled();
  });

  it('does not bypass unrelated query parameters on hashed assets', async () => {
    const sw = createServiceWorkerHarness();
    const first = await sw.dispatchFetch('/assets/index-abc.js?theme=dark');
    const second = await sw.dispatchFetch('/assets/index-abc.js?theme=dark');

    expect(first.responded).toBe(true);
    expect(first.response?.body).toBe('network:http://localhost:1420/assets/index-abc.js?theme=dark');
    expect(second.responded).toBe(true);
    expect(second.response?.body).toBe('network:http://localhost:1420/assets/index-abc.js?theme=dark');
    expect(sw.fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    '/assets/index-abc123.js',
    '/assets/style-def456.css',
    '/icon.svg',
    '/manifest.webmanifest',
  ])('serves %s cache-first and skips caching non-ok responses', async (assetPath) => {
    const sw = createServiceWorkerHarness(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('missing')) {
        return createResponse('not found', 404);
      }
      return createResponse(`fresh:${url}`, 200);
    });

    const miss = await sw.dispatchFetch(assetPath);
    expect(miss.responded).toBe(true);
    expect(miss.response?.body).toBe(`fresh:${SW_ORIGIN}${assetPath}`);
    expect(sw.fetchMock).toHaveBeenCalledTimes(1);

    const hit = await sw.dispatchFetch(assetPath);
    expect(hit.responded).toBe(true);
    expect(hit.response?.body).toBe(`fresh:${SW_ORIGIN}${assetPath}`);
    expect(sw.fetchMock).toHaveBeenCalledTimes(1);

    const notFound = await sw.dispatchFetch('/assets/missing-deadbeef.js');
    expect(notFound.responded).toBe(true);
    expect(notFound.response?.status).toBe(404);
    const cache = await sw.caches.open('family-os-shell-v3');
    expect(await cache.match('/assets/missing-deadbeef.js')).toBeUndefined();
  });

  it('uses network-first for HTML navigations, skips caching 500s, and falls back sequentially offline', async () => {
    let mode: 'fresh' | 'error-500' | 'offline' = 'fresh';
    const sw = createServiceWorkerHarness(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (mode === 'offline') {
        throw new Error('Network offline');
      }
      if (mode === 'error-500') {
        return createResponse('internal error', 500);
      }
      return createResponse(`<html>fresh:${url}</html>`, 200);
    });

    sw.caches.seed('family-os-shell-v3', '/', createResponse('<html>stale-root</html>'));
    sw.caches.seed('family-os-shell-v3', '/mobile', createResponse('<html>stale-mobile</html>'));

    // Online: returns fresh HTML and updates cache
    const navHome = await sw.dispatchFetch('/', { mode: 'navigate' });
    expect(navHome.response?.body).toBe(`<html>fresh:${SW_ORIGIN}/</html>`);
    expect((await sw.caches.match('/'))?.body).toBe(`<html>fresh:${SW_ORIGIN}/</html>`);

    const navMobile = await sw.dispatchFetch('/mobile', { mode: 'navigate' });
    expect(navMobile.response?.body).toBe(`<html>fresh:${SW_ORIGIN}/mobile</html>`);
    expect((await sw.caches.match('/mobile'))?.body).toBe(`<html>fresh:${SW_ORIGIN}/mobile</html>`);

    // 500 response: returns 500 without overwriting cached HTML
    mode = 'error-500';
    const navError = await sw.dispatchFetch('/', { mode: 'navigate' });
    expect(navError.response?.status).toBe(500);
    expect((await sw.caches.match('/'))?.body).toBe(`<html>fresh:${SW_ORIGIN}/</html>`);

    // Offline fallback chain: request -> /mobile -> /
    mode = 'offline';
    const offlineExact = await sw.dispatchFetch('/', { mode: 'navigate' });
    expect(offlineExact.response?.body).toBe(`<html>fresh:${SW_ORIGIN}/</html>`);

    const offlineMobileFallback = await sw.dispatchFetch('/unknown-route', { mode: 'navigate' });
    expect(offlineMobileFallback.response?.body).toBe(`<html>fresh:${SW_ORIGIN}/mobile</html>`);

    const cache = await sw.caches.open('family-os-shell-v3');
    cache.entries.delete(`${SW_ORIGIN}/mobile`);
    const offlineRootFallback = await sw.dispatchFetch('/unknown-route', { mode: 'navigate' });
    expect(offlineRootFallback.response?.body).toBe(`<html>fresh:${SW_ORIGIN}/</html>`);

    cache.entries.delete(`${SW_ORIGIN}/`);
    await expect(sw.dispatchFetch('/unknown-route', { mode: 'navigate' })).rejects.toThrow(
      'Network offline'
    );
  });

  it('uses network-first for non-hashed same-origin resources with offline cache fallback', async () => {
    let offline = false;
    const sw = createServiceWorkerHarness(async (input) => {
      if (offline) {
        throw new Error('Network offline');
      }
      const url = typeof input === 'string' ? input : input.url;
      return createResponse(`fresh:${url}`, 200);
    });

    sw.caches.seed('family-os-shell-v3', '/custom.js', createResponse('stale:/custom.js'));
    sw.caches.seed('family-os-shell-v3', '/robots.txt', createResponse('stale:/robots.txt'));
    sw.caches.seed('family-os-shell-v3', '/index.html', createResponse('stale:/index.html'));

    for (const resource of ['/custom.js', '/robots.txt', '/index.html']) {
      const res = await sw.dispatchFetch(resource);
      expect(res.responded).toBe(true);
      expect(res.response?.body).toBe(`fresh:${SW_ORIGIN}${resource}`);
      expect((await sw.caches.match(resource))?.body).toBe(`fresh:${SW_ORIGIN}${resource}`);
    }

    offline = true;
    const cachedRes = await sw.dispatchFetch('/custom.js');
    expect(cachedRes.response?.body).toBe(`fresh:${SW_ORIGIN}/custom.js`);

    await expect(sw.dispatchFetch('/uncached.txt')).rejects.toThrow('Network offline');
  });
});

describe('cleanupDevServiceWorkers', () => {
  it('unregisters all service workers and deletes only family-os-shell-* caches', async () => {
    const unregisterA = vi.fn(async () => true);
    const unregisterB = vi.fn(async () => true);
    const deletedKeys: string[] = [];

    const serviceWorker: ServiceWorkerContainerLike = {
      getRegistrations: vi.fn(async () => [
        { unregister: unregisterA },
        { unregister: unregisterB },
      ]),
    };

    const caches: CacheStorageLike = {
      keys: vi.fn(async () => [
        `${SHELL_CACHE_PREFIX}v1`,
        `${SHELL_CACHE_PREFIX}v2`,
        `${SHELL_CACHE_PREFIX}v3`,
        'other-app-cache',
      ]),
      delete: vi.fn(async (key: string) => {
        deletedKeys.push(key);
        return true;
      }),
    };

    await cleanupDevServiceWorkers({ serviceWorker, caches });

    expect(unregisterA).toHaveBeenCalledTimes(1);
    expect(unregisterB).toHaveBeenCalledTimes(1);
    expect(deletedKeys).toEqual([
      `${SHELL_CACHE_PREFIX}v1`,
      `${SHELL_CACHE_PREFIX}v2`,
      `${SHELL_CACHE_PREFIX}v3`,
    ]);
  });

  it('resolves window.caches and navigator.serviceWorker from globals when deps are omitted', async () => {
    const unregister = vi.fn(async () => true);
    const deleteCache = vi.fn(async () => true);

    stubGlobal('navigator', {
      serviceWorker: {
        getRegistrations: async () => [{ unregister }],
      },
    });
    stubGlobal('window', {
      caches: {
        keys: async () => ['family-os-shell-v2', 'unrelated-cache'],
        delete: deleteCache,
      },
    });

    await cleanupDevServiceWorkers();

    expect(unregister).toHaveBeenCalledTimes(1);
    expect(deleteCache).toHaveBeenCalledTimes(1);
    expect(deleteCache).toHaveBeenCalledWith('family-os-shell-v2');
  });

  it('handles missing globals, throwing window.caches getters, and rejecting APIs gracefully', async () => {
    stubGlobal('window', undefined);
    stubGlobal('navigator', undefined);
    await expect(cleanupDevServiceWorkers()).resolves.toBeUndefined();

    const blockedWindow = {};
    Object.defineProperty(blockedWindow, 'caches', {
      get() {
        throw new Error('SecurityError: CacheStorage disabled');
      },
    });
    const blockedNavigator = {};
    Object.defineProperty(blockedNavigator, 'serviceWorker', {
      get() {
        throw new Error('SecurityError: ServiceWorker disabled');
      },
    });
    stubGlobal('window', blockedWindow);
    stubGlobal('navigator', blockedNavigator);
    await expect(cleanupDevServiceWorkers()).resolves.toBeUndefined();

    await expect(
      cleanupDevServiceWorkers({
        serviceWorker: {
          getRegistrations: async () => {
            throw new Error('getRegistrations failed');
          },
        },
        caches: {
          keys: async () => {
            throw new Error('keys failed');
          },
          delete: async () => false,
        },
      })
    ).resolves.toBeUndefined();

    await expect(
      cleanupDevServiceWorkers({
        serviceWorker: {
          getRegistrations: async () => [
            {
              unregister: async () => {
                throw new Error('unregister failed');
              },
            },
          ],
        },
        caches: {
          keys: async () => ['family-os-shell-v2'],
          delete: async () => {
            throw new Error('delete failed');
          },
        },
      })
    ).resolves.toBeUndefined();
  });
});
