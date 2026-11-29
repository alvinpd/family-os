export const SHELL_CACHE_PREFIX = 'family-os-shell-';

export interface ServiceWorkerRegistrationLike {
  unregister(): Promise<unknown>;
}

export interface ServiceWorkerContainerLike {
  getRegistrations(): Promise<readonly ServiceWorkerRegistrationLike[]>;
}

export interface CacheStorageLike {
  keys(): Promise<readonly string[]>;
  delete(cacheName: string): Promise<unknown>;
}

export interface DevCleanupDeps {
  serviceWorker?: ServiceWorkerContainerLike | null;
  caches?: CacheStorageLike | null;
}

function resolveServiceWorker(deps?: DevCleanupDeps): ServiceWorkerContainerLike | null {
  if (deps && 'serviceWorker' in deps) {
    return deps.serviceWorker ?? null;
  }
  if (typeof navigator === 'undefined') {
    return null;
  }
  try {
    return 'serviceWorker' in navigator
      ? (navigator.serviceWorker as unknown as ServiceWorkerContainerLike)
      : null;
  } catch {
    return null;
  }
}

function resolveCaches(deps?: DevCleanupDeps): CacheStorageLike | null {
  if (deps && 'caches' in deps) {
    return deps.caches ?? null;
  }
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return 'caches' in window ? ((window.caches as unknown as CacheStorageLike | undefined) ?? null) : null;
  } catch {
    return null;
  }
}

async function unregisterServiceWorkers(
  serviceWorker: ServiceWorkerContainerLike | null
): Promise<void> {
  if (!serviceWorker || typeof serviceWorker.getRegistrations !== 'function') {
    return;
  }
  try {
    const registrations = await serviceWorker.getRegistrations();
    await Promise.all(
      registrations.map((registration) =>
        Promise.resolve(registration.unregister()).catch(() => undefined)
      )
    );
  } catch {
    // Ignore registration cleanup errors in restricted or unsupported contexts.
  }
}

async function deleteShellCaches(cacheStorage: CacheStorageLike | null): Promise<void> {
  if (
    !cacheStorage ||
    typeof cacheStorage.keys !== 'function' ||
    typeof cacheStorage.delete !== 'function'
  ) {
    return;
  }
  try {
    const keys = await cacheStorage.keys();
    const shellKeys = keys.filter((key) => key.startsWith(SHELL_CACHE_PREFIX));
    await Promise.all(
      shellKeys.map((key) => Promise.resolve(cacheStorage.delete(key)).catch(() => undefined))
    );
  } catch {
    // Ignore Cache Storage cleanup errors in restricted or unsupported contexts.
  }
}

/**
 * Unregisters any Service Workers on the current origin and deletes stale
 * `family-os-shell-*` caches so dev environments self-heal after older SW installs.
 */
export async function cleanupDevServiceWorkers(deps?: DevCleanupDeps): Promise<void> {
  const serviceWorker = resolveServiceWorker(deps);
  const cacheStorage = resolveCaches(deps);
  await Promise.all([
    unregisterServiceWorkers(serviceWorker),
    deleteShellCaches(cacheStorage),
  ]);
}
