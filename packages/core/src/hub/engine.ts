import os from 'node:os';
import path from 'node:path';
import {
  canMemberAccessBot,
  computeEffectiveSpaces,
  type AccessContext,
  type BotManifest,
  type ChatMessage,
  type FamilyMember,
  type SpaceId,
} from '@family-orca/shared';
import { HouseholdDatabase } from '../db/sqlite.js';
import { PolicyRepository } from '../repository/policy-repository.js';
import { BotWorkspaceLoader } from '../bots/workspace-loader.js';
import { HubServer } from './server.js';

export interface FamilyOrcaHubOptions {
  dataDir?: string;
  dbPath?: string;
  templatesDir?: string;
  host?: string;
  port?: number;
  seedDemo?: boolean;
}

/**
 * All-in-one embedded hub engine instantiated by Electron's main process
 * (or directly in tests / CLI).
 */
export class FamilyOrcaHub {
  public readonly dataDir: string;
  public readonly db: HouseholdDatabase;
  public readonly repository: PolicyRepository;
  public readonly botLoader: BotWorkspaceLoader;
  public readonly server: HubServer;

  constructor(options: FamilyOrcaHubOptions = {}) {
    this.dataDir = options.dataDir ?? path.join(os.homedir(), '.family-orca');
    const dbPath = options.dbPath ?? path.join(this.dataDir, 'household.db');

    this.db = new HouseholdDatabase(dbPath);
    this.repository = new PolicyRepository(this.db);
    this.botLoader = new BotWorkspaceLoader({
      botsDir: path.join(this.dataDir, 'bots'),
    });
    this.server = new HubServer(this.repository, this.botLoader, {
      host: options.host ?? '127.0.0.1',
      port: options.port ?? 4848,
      dataDir: this.dataDir,
    });

    try {
      this.repository.seedDefaults();
      if (options.templatesDir) {
        this.botLoader.seedStarterBots(options.templatesDir);
      }
      if (options.seedDemo) {
        this.seedDemoDataIfEmpty();
      }
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  async start(): Promise<{ host: string; port: number; url: string; wsUrl: string }> {
    return this.server.start();
  }

  async stop(): Promise<void> {
    await this.server.stop();
    this.db.close();
  }

  /**
   * Generates a space-aware starter reply for local interactive chat before
   * live LLM provider keys (Phase 2) are configured.
   */
  sendUserMessageAndReply(
    member: FamilyMember,
    bot: BotManifest,
    activeSpace: SpaceId,
    content: string
  ): { userMessage: ChatMessage; botReply: ChatMessage } {
    const ctx: AccessContext = { member, bot, activeSpace };
    const userMessage = this.repository.addMessage(ctx, {
      senderType: 'member',
      senderId: member.id,
      content,
    });

    const effective = computeEffectiveSpaces(ctx);
    const matchingMemories = this.repository.listMemoryEntries(ctx, false).slice(0, 2);
    const memoryHint =
      matchingMemories.length > 0
        ? ` Grounded in ${matchingMemories.length} memory note(s) scoped strictly to [${effective.join(', ')}].`
        : ` Scoped strictly to [${effective.join(', ')}].`;

    let replyText: string;
    if (bot.id === 'tutor') {
      replyText = `Great question, ${member.displayName}! Let's work through it step by step (Socratic mode — hints only): what is the very first clue or known quantity in "${content.slice(0, 80)}"?${memoryHint}`;
    } else if (bot.id === 'household-cfo') {
      replyText = `[Parents-Only · ${activeSpace}] Noted for ${member.displayName}: "${content.slice(0, 80)}". Any payment or transfer will create a Tier 2/3 Needs You approval card before money moves.${memoryHint}`;
    } else if (bot.id === 'home-ops') {
      replyText = `[Home Ops · ${activeSpace}] Comfort controls (lights & thermostat) are Tier 1 reversible; exterior locks remain Tier 3 parents-only. Ready to help with "${content.slice(0, 80)}".${memoryHint}`;
    } else {
      replyText = `[${bot.name} · ${activeSpace}] Got it, ${member.displayName}! I logged your request ("${content.slice(0, 80)}") under space "${activeSpace}".${memoryHint}`;
    }

    const botReply = this.repository.addMessage(ctx, {
      senderType: 'bot',
      senderId: bot.id,
      content: replyText,
    });

    this.server.broadcast({
      type: 'message:created',
      spaceId: activeSpace,
      payload: { userMessage, botReply },
    });

    return { userMessage, botReply };
  }

  /**
   * Seeds realistic starter items, memories, and greetings across multiple Spaces
   * so ACL isolation and `Needs You` approval workflows are immediately demonstrable.
   */
  seedDemoDataIfEmpty(): void {
    const mom = this.repository.getMember('mom');
    const leo = this.repository.getMember('leo');
    const bots = this.botLoader.getManifestMap();
    const scheduler = bots.get('scheduler');
    const homeChef = bots.get('home-chef');
    const cfo = bots.get('household-cfo');
    const tutor = bots.get('tutor');
    const homeOps = bots.get('home-ops');

    if (!mom || !leo || !scheduler || !homeChef || !cfo || !tutor || !homeOps) {
      return;
    }

    const sharedCtx: AccessContext = { member: mom, bot: scheduler, activeSpace: 'family:shared' };
    if (this.repository.listItems(sharedCtx).length > 0) {
      return;
    }

    // 1. Shared space Needs You item (Tier 2 — parents:either)
    this.repository.createItem(
      { member: mom, bot: homeChef, activeSpace: 'family:shared' },
      {
        title: 'Approve Weekly Grocery Delivery Cart ($142.80)',
        summary:
          'Home Chef assembled a nut-free weeknight meal plan + pantry restock for Tuesday 5 PM delivery.',
        priority: 'high',
        needsYou: {
          id: 'ask_grocery_cart',
          question: 'Approve $142.80 grocery delivery for Tuesday 5–6 PM?',
          details:
            'Includes ingredients for veggie stir-fry, lentil soup, and Friday pizza night. Checked against Leo tree-nut sensitivity.',
          target: 'parents:either',
          riskTier: 2,
          options: [
            { id: 'approve_order', label: 'Approve & Place Order', style: 'primary' },
            { id: 'pickup_instead', label: 'Switch to Curbside Pickup', style: 'secondary' },
            { id: 'cancel_order', label: 'Cancel Cart', style: 'danger' },
          ],
          approvals: [],
        },
      }
    );

    // 2. Shared space active item
    this.repository.createItem(sharedCtx, {
      title: 'Coordinate Wednesday Soccer Pickup',
      summary: 'Dad work calendar shows free window after 4:15 PM (free/busy only).',
      status: 'in_progress',
      priority: 'normal',
    });

    // 3. Parents-only Tier 3 Dual-Parent Needs You item (`family:parents`)
    const parentsCtx: AccessContext = { member: mom, bot: cfo, activeSpace: 'family:parents' };
    this.repository.createItem(parentsCtx, {
      title: 'Summer Robotics & Soccer Camp Deposit ($650)',
      summary:
        'Household CFO flagged early-bird registration closing Friday. Exceeds $250 dual-parent threshold.',
      priority: 'urgent',
      needsYou: {
        id: 'ask_camp_deposit',
        question: 'Approve $650 summer camp deposit (requires both parents + PIN)?',
        details: 'Debits Household Savings (•••• 4821). Both Mom and Dad must verify with PIN.',
        target: 'parents:both',
        riskTier: 3,
        options: [
          { id: 'approve_deposit', label: 'Authorize $650 Deposit', style: 'primary' },
          { id: 'defer_next_week', label: 'Remind Next Week', style: 'secondary' },
          { id: 'decline_deposit', label: 'Decline', style: 'danger' },
        ],
        approvals: [],
      },
    });

    // 4. Kids study space item (`kids:study`)
    const studyCtx: AccessContext = { member: leo, bot: tutor, activeSpace: 'kids:study' };
    this.repository.createItem(studyCtx, {
      title: 'Grade 4 Fractions & 8s Multiplication Sprint',
      summary: 'Two 20-minute Socratic hint sessions planned before Thursday quiz.',
      status: 'in_progress',
      priority: 'normal',
    });

    // 5. Space-isolated memory entries across Spaces
    this.repository.addMemoryEntry(
      { member: mom, bot: homeChef, activeSpace: 'family:shared' },
      {
        title: 'Household Allergy Guardrail',
        content: 'Keep tree nuts (walnuts/pecans) out of all baked goods and sauces for Leo.',
        tags: ['allergy', 'meals'],
      }
    );
    this.repository.addMemoryEntry(parentsCtx, {
      title: 'Parents-Only Emergency Fund Target',
      content: 'Maintain $18,000 liquid reserve in High-Yield Savings (•••• 4821).',
      tags: ['finances', 'parents-only'],
    });
    this.repository.addMemoryEntry(studyCtx, {
      title: 'Leo Math Hint Style',
      content: 'Use soccer jersey numbers and field halves to explain fractions and 8x tables.',
      tags: ['math', 'socratic'],
    });

    // 6. Welcome messages
    this.repository.addMessage(sharedCtx, {
      senderType: 'bot',
      senderId: scheduler.id,
      content:
        'Welcome to Family Orca! Ask me about this week’s pickups or conflicts—parents’ work calendars stay strictly attenuated to free/busy blocks.',
    });
    this.repository.addMessage(parentsCtx, {
      senderType: 'bot',
      senderId: cfo.id,
      content:
        'Parents-Only workspace active (`family:parents`). Your financial summary and the $650 camp deposit Tier 3 approval card are ready for review.',
    });
    this.repository.addMessage(studyCtx, {
      senderType: 'bot',
      senderId: tutor.id,
      content:
        'Hi Leo & Maya! Ready for homework? Share a problem you are working on and I will guide you with hints—never giving away the final answer.',
    });

    // Verify all accessible bots load cleanly
    for (const bot of bots.values()) {
      canMemberAccessBot(mom, bot);
    }
  }
}
