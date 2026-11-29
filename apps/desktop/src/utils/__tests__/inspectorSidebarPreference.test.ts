import { afterEach, describe, expect, it } from 'vitest';
import {
  INSPECTOR_SIDEBAR_STORAGE_KEY,
  readInspectorSidebarOpen,
  writeInspectorSidebarOpen,
  type StorageLike,
} from '../inspectorSidebarPreference';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & {
  dump: () => Record<string, string>;
} {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    dump: () => Object.fromEntries(store.entries()),
  };
}

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');

function stubWindow(value: unknown): void {
  Object.defineProperty(globalThis, 'window', {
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
});

describe('inspectorSidebarPreference', () => {
  it('uses the expected localStorage key', () => {
    expect(INSPECTOR_SIDEBAR_STORAGE_KEY).toBe('family-os:inspector-sidebar-open');
  });

  it('defaults to true when window is undefined (SSR/Node)', () => {
    stubWindow(undefined);
    expect(readInspectorSidebarOpen()).toBe(true);
    expect(() => writeInspectorSidebarOpen(false)).not.toThrow();
  });

  it('defaults to true when key is unset or storage is null', () => {
    expect(readInspectorSidebarOpen(null)).toBe(true);
    expect(readInspectorSidebarOpen(createMemoryStorage())).toBe(true);
  });

  it('reads false when persisted as "false" and true when persisted as "true" or unexpected values', () => {
    expect(
      readInspectorSidebarOpen(
        createMemoryStorage({ [INSPECTOR_SIDEBAR_STORAGE_KEY]: 'false' })
      )
    ).toBe(false);
    expect(
      readInspectorSidebarOpen(
        createMemoryStorage({ [INSPECTOR_SIDEBAR_STORAGE_KEY]: 'true' })
      )
    ).toBe(true);
    expect(
      readInspectorSidebarOpen(
        createMemoryStorage({ [INSPECTOR_SIDEBAR_STORAGE_KEY]: 'unexpected' })
      )
    ).toBe(true);
  });

  it('persists boolean state as stringified values in storage', () => {
    const storage = createMemoryStorage();
    writeInspectorSidebarOpen(false, storage);
    expect(storage.dump()[INSPECTOR_SIDEBAR_STORAGE_KEY]).toBe('false');
    expect(readInspectorSidebarOpen(storage)).toBe(false);

    writeInspectorSidebarOpen(true, storage);
    expect(storage.dump()[INSPECTOR_SIDEBAR_STORAGE_KEY]).toBe('true');
    expect(readInspectorSidebarOpen(storage)).toBe(true);
  });

  it('safely handles throwing storage methods and throwing window.localStorage getter', () => {
    const throwingStorage: StorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readInspectorSidebarOpen(throwingStorage)).toBe(true);
    expect(() => writeInspectorSidebarOpen(false, throwingStorage)).not.toThrow();

    const blockedWindow = {};
    Object.defineProperty(blockedWindow, 'localStorage', {
      get() {
        throw new Error('SecurityError: access denied');
      },
    });
    stubWindow(blockedWindow);

    expect(readInspectorSidebarOpen()).toBe(true);
    expect(() => writeInspectorSidebarOpen(false)).not.toThrow();
  });
});
