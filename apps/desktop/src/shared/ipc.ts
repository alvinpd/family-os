import type {
  BotManifest,
  BotWorkspace,
  ChatMessage,
  FamilyMember,
  HouseholdItem,
  MemoryEntry,
  Space,
  SpaceId,
} from '@family-orca/shared';

export interface BotRosterEntry {
  manifest: BotManifest;
  accessible: boolean;
  effectiveSpaces: SpaceId[];
  reason: string;
}

export interface HubBootstrapState {
  hubUrl: string;
  wsUrl: string;
  dataDir: string;
  members: Array<FamilyMember & { effectivePermittedSpaces: SpaceId[] }>;
  spaces: Space[];
  activeMemberId: string;
  activeSpaceId: SpaceId;
  bots: BotRosterEntry[];
}

export interface FamilyOrcaBridge {
  getBootstrapState(memberId?: string, spaceId?: SpaceId): Promise<HubBootstrapState>;
  getBotWorkspace(memberId: string, botId: string): Promise<BotWorkspace>;
  updateBotMemory(memberId: string, botId: string, memoryMd: string): Promise<BotWorkspace>;
  listItems(memberId: string, botId: string, spaceId: SpaceId): Promise<HouseholdItem[]>;
  approveNeedsYou(
    memberId: string,
    botId: string,
    spaceId: SpaceId,
    itemId: string,
    optionId: string,
    verifiedWithPin: boolean
  ): Promise<HouseholdItem>;
  listMessages(memberId: string, botId: string, spaceId: SpaceId): Promise<ChatMessage[]>;
  sendMessage(
    memberId: string,
    botId: string,
    spaceId: SpaceId,
    content: string
  ): Promise<{ userMessage: ChatMessage; botReply: ChatMessage }>;
  listMemories(memberId: string, botId: string, spaceId: SpaceId): Promise<MemoryEntry[]>;
  addMemory(
    memberId: string,
    botId: string,
    spaceId: SpaceId,
    title: string,
    content: string
  ): Promise<MemoryEntry>;
}
