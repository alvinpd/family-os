import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canMemberAccessBot,
  type AccessContext,
  type BotManifest,
  type ChecklistItem,
  type FamilyMember,
  type SpaceId,
} from '@family-os/shared';
import { HouseholdDatabase } from '../db/sqlite.js';
import { PolicyRepository } from '../repository/policy-repository.js';
import { BotWorkspaceLoader } from '../bots/workspace-loader.js';
import { BotRunner, type BotChatResult } from '../bots/bot-runner.js';
import { LlmRouter } from '../llm/llm-router.js';
import { SecretStore } from '../secrets/secret-store.js';
import { PairingManager } from '../pairing/pairing-manager.js';
import { HubEventBus } from '../automations/event-bus.js';
import { AutomationEngine } from '../automations/automation-engine.js';
import { LookAroundRunner } from '../automations/look-around.js';
import { EncryptedVault } from '../vault/encrypted-vault.js';
import { LocalFolderWatcher } from '../vault/folder-watcher.js';
import { ConnectorGateway } from '../connectors/connector-gateway.js';
import { InterBotOrchestrator } from '../orchestration/inter-bot-orchestrator.js';
import { PinAuthManager } from '../security/pin-auth-manager.js';
import { SupervisionManager } from '../security/supervision-manager.js';
import { KioskManager } from '../kiosk/kiosk-manager.js';
import { BackupManager } from '../backup/backup-manager.js';
import { HubServer } from './server.js';

export interface FamilyOsHubOptions {
  dataDir?: string;
  dbPath?: string;
  templatesDir?: string;
  staticDir?: string;
  host?: string;
  port?: number;
  seedDemo?: boolean;
  masterKey?: string | Buffer;
  fetchImpl?: typeof fetch;
  automationTickIntervalMs?: number;
  clock?: () => Date;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function detectDefaultStaticDir(): string | undefined {
  const candidates = [
    path.resolve(__dirname, '../../../../apps/desktop/dist'),
    path.resolve(process.cwd(), 'apps/desktop/dist'),
  ];
  return candidates.find((p) => fs.existsSync(path.join(p, 'index.html')));
}

/**
 * All-in-one embedded hub engine launched by the Tauri desktop shell
 * (or directly in tests / CLI).
 */
export class FamilyOsHub {
  public readonly dataDir: string;
  public readonly db: HouseholdDatabase;
  public readonly repository: PolicyRepository;
  public readonly botLoader: BotWorkspaceLoader;
  public readonly secretStore: SecretStore;
  public readonly llmRouter: LlmRouter;
  public readonly pairingManager: PairingManager;
  public readonly botRunner: BotRunner;
  public readonly eventBus: HubEventBus;
  public readonly vault: EncryptedVault;
  public readonly folderWatcher: LocalFolderWatcher;
  public readonly connectorGateway: ConnectorGateway;
  public readonly orchestrator: InterBotOrchestrator;
  public readonly automationEngine: AutomationEngine;
  public readonly lookAroundRunner: LookAroundRunner;
  public readonly pinAuthManager: PinAuthManager;
  public readonly supervisionManager: SupervisionManager;
  public readonly kioskManager: KioskManager;
  public readonly backupManager: BackupManager;
  public readonly server: HubServer;
  private readonly clock: () => Date;
  private readonly automationTickIntervalMs: number;
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: FamilyOsHubOptions = {}) {
    this.clock = options.clock ?? (() => new Date());
    this.dataDir = options.dataDir ?? path.join(os.homedir(), '.family-os');
    this.automationTickIntervalMs = options.automationTickIntervalMs ?? 15_000;
    const dbPath = options.dbPath ?? path.join(this.dataDir, 'household.db');

    this.db = new HouseholdDatabase(dbPath);
    this.repository = new PolicyRepository(this.db);
    this.botLoader = new BotWorkspaceLoader({
      botsDir: path.join(this.dataDir, 'bots'),
    });
    this.secretStore = new SecretStore({
      dataDir: this.dataDir,
      masterKey: options.masterKey,
    });
    this.llmRouter = new LlmRouter(this.secretStore, {
      fetchImpl: options.fetchImpl,
      repository: this.repository,
    });
    this.pairingManager = new PairingManager(
      this.db,
      this.repository,
      this.secretStore
    );

    const persistedLan = this.repository.getHubSetting<boolean>('lan_sharing_enabled', false);
    const resolvedHost = options.host ?? (persistedLan ? '0.0.0.0' : '127.0.0.1');

    this.server = new HubServer(
      this.repository,
      this.botLoader,
      this.secretStore,
      this.pairingManager,
      {
        host: resolvedHost,
        port: options.port ?? 4848,
        dataDir: this.dataDir,
        staticDir: options.staticDir ?? detectDefaultStaticDir(),
      }
    );

    this.eventBus = new HubEventBus();
    this.vault = new EncryptedVault(
      this.db,
      this.repository,
      this.secretStore,
      this.dataDir,
      this.eventBus,
      this.server
    );
    this.folderWatcher = new LocalFolderWatcher(this.vault, this.repository);
    this.connectorGateway = new ConnectorGateway(
      this.secretStore,
      this.repository,
      this.folderWatcher,
      this.eventBus,
      this.server,
      { fetchImpl: options.fetchImpl }
    );
    this.pinAuthManager = new PinAuthManager(
      this.db,
      this.repository,
      this.secretStore,
      { clock: options.clock }
    );
    this.supervisionManager = new SupervisionManager(
      this.db,
      this.repository,
      { clock: options.clock }
    );
    this.botRunner = new BotRunner(
      this.repository,
      this.botLoader,
      this.llmRouter,
      this.server,
      { clock: options.clock }
    );
    this.botRunner.attachSupervisionManager(this.supervisionManager);

    this.orchestrator = new InterBotOrchestrator(
      this.db,
      this.repository,
      this.botLoader,
      this.botRunner,
      this.server
    );
    this.botRunner.attachOrchestrator(this.orchestrator);
    this.botRunner.attachEventBus(this.eventBus);

    this.automationEngine = new AutomationEngine(
      this.db,
      this.repository,
      this.botLoader,
      this.botRunner,
      this.eventBus,
      this.server
    );
    this.lookAroundRunner = new LookAroundRunner(
      this.db,
      this.repository,
      this.botLoader,
      this.vault,
      this.connectorGateway,
      this.server
    );
    this.kioskManager = new KioskManager(
      this.db,
      this.repository,
      this.pinAuthManager,
      this.botLoader,
      this.connectorGateway,
      this.server,
      { clock: options.clock }
    );
    this.backupManager = new BackupManager(
      this.db,
      this.repository,
      this.secretStore,
      this.dataDir,
      {
        automationEngine: this.automationEngine,
        eventSink: this.server,
        clock: options.clock,
      }
    );
    this.automationEngine.attachBackupExecutor(async (actor) => {
      const res = await this.backupManager.createBackup(actor, {
        trigger: 'scheduled',
        now: options.clock?.(),
      });
      return {
        output: `Created encrypted backup ${res.filename} (${res.sizeBytes} bytes, ${res.fileCount} files).`,
        metadata: {
          archivePath: res.archivePath,
          filename: res.filename,
          sizeBytes: res.sizeBytes,
          fileCount: res.fileCount,
          deletedBackups: res.deletedBackups,
        },
      };
    });

    this.server.attachBotRunner(this.botRunner);
    this.server.attachPhase3Services({
      automationEngine: this.automationEngine,
      lookAroundRunner: this.lookAroundRunner,
      vault: this.vault,
      folderWatcher: this.folderWatcher,
      connectorGateway: this.connectorGateway,
      orchestrator: this.orchestrator,
      eventBus: this.eventBus,
    });
    this.server.attachPhase4Services({
      pinAuthManager: this.pinAuthManager,
      supervisionManager: this.supervisionManager,
      kioskManager: this.kioskManager,
      backupManager: this.backupManager,
      clock: options.clock,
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
      this.automationEngine.dispose();
      this.folderWatcher.stop();
      this.db.close();
      throw err;
    }
  }

  async start(): Promise<{ host: string; port: number; url: string; wsUrl: string }> {
    const addr = await this.server.start();
    if (this.automationTickIntervalMs > 0 && !this.tickTimer) {
      this.tickTimer = setInterval(() => {
        void this.automationEngine.tick(new Date()).catch(() => {
          // Ignore transient errors in background cron/deadline tick
        });
      }, this.automationTickIntervalMs);
      this.tickTimer.unref?.();
    }
    return addr;
  }

  async stop(): Promise<void> {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.automationEngine.dispose();
    this.folderWatcher.stop();
    await this.server.stop();
    this.db.close();
  }

  /**
   * Executes a live bot chat turn through `BotRunner` + `LlmRouter`.
   */
  async sendUserMessageAndReply(
    member: FamilyMember,
    bot: BotManifest,
    activeSpace: SpaceId,
    content: string
  ): Promise<BotChatResult> {
    return this.botRunner.runChat({
      member,
      botId: bot.id,
      activeSpace,
      content,
    });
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

    this.seedStarterArtifactsIfEmpty();
    this.seedStarterCalendarEventsIfEmpty();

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
        'Welcome to Family OS! Ask me about this week’s pickups or conflicts—parents’ work calendars stay strictly attenuated to free/busy blocks.',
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

    // 7. Starter Phase 3 automations & encrypted vault documents (emits no events during seed)
    if (this.automationEngine.listAutomations(mom).length === 0) {
      this.automationEngine.createAutomation(mom, {
        kind: 'event',
        botId: 'scheduler',
        spaceId: 'family:shared',
        name: 'Vault Upload Schedule Scan',
        triggerEvent: 'vault.file_uploaded',
        prompt: 'Inspect the newly uploaded shared file and summarize key family dates.',
        enabled: true,
        once: false,
      });
      this.automationEngine.createAutomation(mom, {
        kind: 'cron',
        botId: 'household-cfo',
        spaceId: 'family:parents',
        name: 'Weekly Parents Bill Digest',
        cronExpr: '0 9 * * 0',
        prompt: 'Review upcoming bills and renewal dates in family:parents.',
        enabled: true,
        once: false,
      });
    }

    if (this.vault.listDocuments(mom).length === 0) {
      this.vault.seedDocumentSync(mom, {
        filename: 'fall-soccer-schedule.txt',
        mimeType: 'text/plain',
        spaceId: 'family:shared',
        content: Buffer.from(
          'Leo Fall Soccer Schedule: Practice Wednesdays 4:30 PM at North Field. Bring blue jersey and water.',
          'utf8'
        ),
        tags: ['soccer', 'schedule'],
      });
      this.vault.seedDocumentSync(mom, {
        filename: 'home-warranty-renewal.txt',
        mimeType: 'text/plain',
        spaceId: 'family:parents',
        content: Buffer.from(
          'Parents-Only Home Warranty Policy #HW-4821. Annual Renewal $540.00. Expiry: 2026-12-20.',
          'utf8'
        ),
        tags: ['warranty', 'renewal'],
      });
    }

    // Verify all accessible bots load cleanly
    for (const bot of bots.values()) {
      canMemberAccessBot(mom, bot);
    }

    this.kioskManager.seedDefaultKioskDataIfEmpty();
  }

  /**
   * Seeds starter Household Artifacts (Shared Grocery List, Weekly Meal Plan,
   * and Parents-Only Monthly Bills Checklist) when the artifacts table is empty.
   */
  seedStarterArtifactsIfEmpty(): void {
    const existing = this.db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM artifacts');
    if (Number(existing?.cnt ?? 0) > 0) {
      return;
    }

    const mom = this.repository.getMember('mom');
    const bots = this.botLoader.getManifestMap();
    const homeChef = bots.get('home-chef');
    const cfo = bots.get('household-cfo');
    if (!mom || !homeChef || !cfo) {
      return;
    }

    const now = new Date().toISOString();
    const makeItem = (
      text: string,
      category: string,
      addedBy: string
    ): ChecklistItem => ({
      id: `itm_${crypto.randomUUID().slice(0, 8)}`,
      text,
      category,
      checked: false,
      addedBy,
      addedAt: now,
    });

    this.repository.createArtifact(
      { member: mom, bot: homeChef, activeSpace: 'family:shared' },
      {
        kind: 'grocery_list',
        title: 'Shared Grocery List',
        ownerBotId: 'home-chef',
        updatedByBotId: 'home-chef',
        content: {
          items: [
            makeItem('Oat milk', 'Dairy & Alt', 'Home Chef'),
            makeItem('Honeycrisp apples', 'Produce', 'Home Chef'),
            makeItem('Broccoli florets', 'Produce', 'Home Chef'),
            makeItem('Sourdough bread', 'Bakery', 'Home Chef'),
          ],
        },
      }
    );

    this.repository.createArtifact(
      { member: mom, bot: homeChef, activeSpace: 'family:shared' },
      {
        kind: 'meal_plan',
        title: 'Weekly Meal Plan',
        ownerBotId: 'home-chef',
        updatedByBotId: 'home-chef',
        content: {
          days: [
            {
              day: 'Monday',
              meal: 'Sheet-Pan Lemon Herb Chicken & Veggies',
              notes: 'Nut-free, served with roasted broccoli and rice.',
            },
            {
              day: 'Tuesday',
              meal: '20-Minute Veggie Stir-Fry & Tofu',
              notes: 'Quick weeknight prep before soccer pickup.',
            },
            {
              day: 'Wednesday',
              meal: 'Hearty Lentil & Tomato Soup with Sourdough',
              notes: 'Warm & ready after Wednesday practice.',
            },
            {
              day: 'Thursday',
              meal: 'Baked Salmon, Sweet Potatoes & Green Beans',
              notes: 'Allergy-safe family dinner.',
            },
            {
              day: 'Friday',
              meal: 'Homemade Margherita Pizza Night',
              notes: 'Leo & Maya build-your-own toppings.',
            },
          ],
        },
      }
    );

    this.repository.createArtifact(
      { member: mom, bot: cfo, activeSpace: 'family:parents' },
      {
        kind: 'checklist',
        title: 'Monthly Bills Checklist',
        ownerBotId: 'household-cfo',
        updatedByBotId: 'household-cfo',
        content: {
          items: [
            makeItem('Mortgage autopay (1st of month)', 'Housing', 'Household CFO'),
            makeItem('Electric & Gas utility', 'Utilities', 'Household CFO'),
            makeItem('Fiber internet', 'Utilities', 'Household CFO'),
            makeItem('Home Warranty renewal ($540)', 'Insurance', 'Household CFO'),
          ],
        },
      }
    );
  }

  /**
   * Seeds realistic demo calendar events across `family:shared`, `family:parents`,
   * and `member:mom:private` relative to the current date when `calendar_events` is empty.
   * Idempotent so existing DBs upgraded to v6 also receive starter calendar events cleanly.
   */
  seedStarterCalendarEventsIfEmpty(): void {
    const existing = this.db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM calendar_events');
    if (Number(existing?.cnt ?? 0) > 0) {
      return;
    }

    const mom = this.repository.getMember('mom');
    const bots = this.botLoader.getManifestMap();
    const scheduler = bots.get('scheduler');
    const cfo = bots.get('household-cfo');
    if (!mom || !scheduler || !cfo) {
      return;
    }

    const baseNow = this.clock();
    const makeWindow = (
      dayOffset: number,
      startHour: number,
      startMin: number,
      durationMinutes: number
    ) => {
      const start = new Date(
        baseNow.getFullYear(),
        baseNow.getMonth(),
        baseNow.getDate() + dayOffset,
        startHour,
        startMin,
        0,
        0
      );
      const end = new Date(start.getTime() + durationMinutes * 60_000);
      return { startAt: start.toISOString(), endAt: end.toISOString() };
    };

    const sharedCtx: AccessContext = { member: mom, bot: scheduler, activeSpace: 'family:shared' };
    const sharedSeeds = [
      {
        title: 'Leo Soccer Practice',
        ...makeWindow(0, 16, 30, 75),
        category: 'sports' as const,
        memberIds: ['leo', 'dad'],
        location: 'Oak Park Field #2',
        description: 'Bring blue jersey, shin guards, and water bottle.',
      },
      {
        title: 'Family Taco Night',
        ...makeWindow(0, 18, 15, 60),
        category: 'family' as const,
        memberIds: ['mom', 'dad', 'maya', 'leo'],
        location: 'Kitchen',
        description: 'Nut-free taco bar with black beans, avocado, and roasted corn.',
      },
      {
        title: 'Maya Robotics Club',
        ...makeWindow(1, 17, 0, 60),
        category: 'school' as const,
        memberIds: ['maya', 'mom'],
        location: 'Lincoln High Lab B',
        description: 'Team drivetrain test and Mom pickup at 6:00 PM.',
      },
      {
        title: 'Dentist Checkup',
        ...makeWindow(2, 15, 0, 60),
        category: 'medical' as const,
        memberIds: ['leo', 'mom'],
        location: 'Bright Smile Dental',
        description: 'Routine 6-month cleaning for Leo.',
      },
      {
        title: 'Family Pizza & Movie Night',
        ...makeWindow(4, 18, 30, 120),
        category: 'family' as const,
        memberIds: ['mom', 'dad', 'maya', 'leo'],
        location: 'Living Room',
        description: 'Homemade Margherita pizza and family movie pick.',
      },
      {
        title: 'Saturday Morning Hike',
        ...makeWindow(6, 9, 0, 150),
        category: 'family' as const,
        memberIds: ['mom', 'dad', 'maya', 'leo'],
        location: 'Cedar Ridge Trailhead',
        description: 'Pack trail snacks and extra water.',
      },
      {
        title: 'Leo Soccer Scrimmage',
        ...makeWindow(8, 16, 30, 75),
        category: 'sports' as const,
        memberIds: ['leo', 'dad', 'mom'],
        location: 'Oak Park Field #2',
        description: 'Friendly scrimmage against Eastside U10.',
      },
    ];

    for (const seed of sharedSeeds) {
      this.repository.createCalendarEvent(sharedCtx, {
        ...seed,
        source: 'local',
      });
    }

    const parentsCtx: AccessContext = { member: mom, bot: cfo, activeSpace: 'family:parents' };
    this.repository.createCalendarEvent(parentsCtx, {
      title: 'Tax Advisor Review',
      ...makeWindow(1, 11, 0, 60),
      category: 'personal',
      memberIds: ['mom', 'dad'],
      location: 'Video Call (Private)',
      description: 'Annual household tax projection and 529 contribution check.',
      source: 'local',
    });

    this.repository.createCalendarEventForMember(mom, {
      spaceId: 'member:mom:private',
      title: 'Personal Wellness Reminder',
      ...makeWindow(3, 13, 0, 45),
      category: 'personal',
      memberIds: ['mom'],
      description: 'Quiet midday stretch & journal check-in.',
      source: 'local',
    });
  }
}
