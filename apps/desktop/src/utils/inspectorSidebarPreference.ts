export const INSPECTOR_SIDEBAR_STORAGE_KEY = 'family-os:inspector-sidebar-open';

export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) {
    return storage;
  }
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Reads the persisted visibility preference for the Soul / Memory / Space inspector sidebar.
 * Defaults to `true` (shown) when running in SSR or when storage is unavailable/unset.
 */
export function readInspectorSidebarOpen(storage?: StorageLike | null): boolean {
  const target = resolveStorage(storage);
  if (!target) {
    return true;
  }
  try {
    const raw = target.getItem(INSPECTOR_SIDEBAR_STORAGE_KEY);
    if (raw === 'false') {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

/**
 * Persists the visibility preference for the Soul / Memory / Space inspector sidebar.
 * Safely ignores storage access failures in restricted or SSR environments.
 */
export function writeInspectorSidebarOpen(
  isOpen: boolean,
  storage?: StorageLike | null
): void {
  const target = resolveStorage(storage);
  if (!target) {
    return;
  }
  try {
    target.setItem(INSPECTOR_SIDEBAR_STORAGE_KEY, String(isOpen));
  } catch {
    // Ignore storage write errors in restricted browser/webview contexts.
  }
}
