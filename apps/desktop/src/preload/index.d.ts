import type { FamilyOrcaBridge } from '../shared/ipc.js';

declare global {
  interface Window {
    familyOrca?: FamilyOrcaBridge;
  }
}

export {};
