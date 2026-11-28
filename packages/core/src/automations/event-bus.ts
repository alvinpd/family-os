import type { ActionRiskTier, HubEventName, NeedsYouTarget, SpaceId } from '@family-os/shared';

export interface HubEventPayloadMap {
  'vault.file_uploaded': {
    documentId: string;
    spaceId: SpaceId;
    filename: string;
    mimeType: string;
    uploadedBy: string;
    tags: string[];
    metadata: Record<string, unknown>;
  };
  'item.needs_you_created': {
    itemId: string;
    spaceId: SpaceId;
    botId: string;
    title: string;
    riskTier: ActionRiskTier;
    target: NeedsYouTarget;
  };
  'chat.mentioned': {
    spaceId: SpaceId;
    fromBotId?: string;
    mentionedBotId: string;
    memberId: string;
    messageId: string;
    content: string;
  };
  'connector.calendar_conflict': {
    spaceId: SpaceId;
    botId: string;
    conflicts: Array<Record<string, unknown>>;
  };
  'connector.home_alert': {
    spaceId: SpaceId;
    botId: string;
    entityId: string;
    action: string;
    severity: 'info' | 'warning' | 'critical';
    message: string;
  };
}

export type HubEventHandler<K extends HubEventName = HubEventName> = (
  payload: HubEventPayloadMap[K]
) => void | Promise<void>;

export type HubAnyEventHandler = <K extends HubEventName>(
  event: K,
  payload: HubEventPayloadMap[K]
) => void | Promise<void>;

/**
 * Typed in-process hub event bus with sequential async dispatch so
 * callers (tests, HTTP endpoints, watchers) can await automation completion cleanly.
 */
export class HubEventBus {
  private readonly handlers = new Map<HubEventName, Set<HubEventHandler<HubEventName>>>();
  private readonly anyHandlers = new Set<HubAnyEventHandler>();

  on<K extends HubEventName>(event: K, handler: HubEventHandler<K>): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    const wrapped = handler as HubEventHandler<HubEventName>;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
    };
  }

  onAny(handler: HubAnyEventHandler): () => void {
    this.anyHandlers.add(handler);
    return () => {
      this.anyHandlers.delete(handler);
    };
  }

  async emit<K extends HubEventName>(
    event: K,
    payload: HubEventPayloadMap[K]
  ): Promise<void> {
    const specific = this.handlers.get(event);
    if (specific) {
      for (const handler of [...specific]) {
        await handler(payload);
      }
    }

    for (const handler of [...this.anyHandlers]) {
      await handler(event, payload);
    }
  }
}
