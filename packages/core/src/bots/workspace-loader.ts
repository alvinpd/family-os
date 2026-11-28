import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {
  BotManifestSchema,
  type BotManifest,
  type BotWorkspace,
} from '@family-orca/shared';

export interface BotWorkspaceLoaderOptions {
  /**
   * Directory holding bot folders (defaults to `~/.family-orca/bots`).
   */
  botsDir?: string;
}

/**
 * Loads, validates, seeds, and updates transparent bot workspaces on disk:
 *   `<botsDir>/<bot-id>/bot.yaml`
 *   `<botsDir>/<bot-id>/SOUL.md`
 *   `<botsDir>/<bot-id>/MEMORY.md`
 *   `<botsDir>/<bot-id>/skills/*.md`
 */
export class BotWorkspaceLoader {
  public readonly botsDir: string;

  constructor(options: BotWorkspaceLoaderOptions = {}) {
    this.botsDir = options.botsDir ?? path.join(os.homedir(), '.family-orca', 'bots');
  }

  /**
   * Copies starter bot templates into `botsDir` without overwriting customized bots
   * unless `overwrite` is true.
   */
  seedStarterBots(templatesDir: string, options?: { overwrite?: boolean }): string[] {
    if (!fs.existsSync(templatesDir)) {
      return [];
    }

    fs.mkdirSync(this.botsDir, { recursive: true });
    const overwrite = options?.overwrite ?? false;
    const seeded: string[] = [];

    const entries = fs.readdirSync(templatesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      const srcBotDir = path.join(templatesDir, entry.name);
      const destBotDir = path.join(this.botsDir, entry.name);
      const srcManifest = path.join(srcBotDir, 'bot.yaml');

      if (!fs.existsSync(srcManifest)) continue;

      if (!overwrite && fs.existsSync(path.join(destBotDir, 'bot.yaml'))) {
        continue;
      }

      this.copyDirectoryRecursive(srcBotDir, destBotDir);
      seeded.push(entry.name);
    }

    return seeded;
  }

  loadAllBots(): BotWorkspace[] {
    if (!fs.existsSync(this.botsDir)) {
      return [];
    }

    const workspaces: BotWorkspace[] = [];
    const entries = fs.readdirSync(this.botsDir, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(this.botsDir, entry.name, 'bot.yaml');
      if (!fs.existsSync(manifestPath)) continue;

      workspaces.push(this.loadBot(entry.name));
    }

    return workspaces.sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
  }

  loadBot(botId: string): BotWorkspace {
    const botDir = path.join(this.botsDir, botId);
    const manifestPath = path.join(botDir, 'bot.yaml');

    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Bot manifest not found at ${manifestPath}`);
    }

    const rawYaml = fs.readFileSync(manifestPath, 'utf8');
    const parsed = YAML.parse(rawYaml);
    const manifest = BotManifestSchema.parse(parsed);

    const soulPath = path.join(botDir, 'SOUL.md');
    const memoryPath = path.join(botDir, 'MEMORY.md');
    const skillsDir = path.join(botDir, 'skills');

    const soulMd = fs.existsSync(soulPath) ? fs.readFileSync(soulPath, 'utf8') : '';
    const memoryMd = fs.existsSync(memoryPath) ? fs.readFileSync(memoryPath, 'utf8') : '';

    const skills: Array<{ name: string; content: string }> = [];
    if (fs.existsSync(skillsDir)) {
      const skillEntries = fs.readdirSync(skillsDir, { withFileTypes: true });
      for (const skillEntry of skillEntries) {
        if (skillEntry.isFile() && skillEntry.name.endsWith('.md')) {
          skills.push({
            name: skillEntry.name.replace(/\.md$/i, ''),
            content: fs.readFileSync(path.join(skillsDir, skillEntry.name), 'utf8'),
          });
        }
      }
    }

    return { manifest, soulMd, memoryMd, skills };
  }

  saveBotWorkspace(workspace: BotWorkspace): void {
    const manifest = BotManifestSchema.parse(workspace.manifest);
    const botDir = path.join(this.botsDir, manifest.id);
    fs.mkdirSync(botDir, { recursive: true });

    fs.writeFileSync(path.join(botDir, 'bot.yaml'), YAML.stringify(manifest), 'utf8');
    fs.writeFileSync(path.join(botDir, 'SOUL.md'), workspace.soulMd, 'utf8');
    fs.writeFileSync(path.join(botDir, 'MEMORY.md'), workspace.memoryMd, 'utf8');

    if (workspace.skills.length > 0) {
      const skillsDir = path.join(botDir, 'skills');
      fs.mkdirSync(skillsDir, { recursive: true });
      for (const skill of workspace.skills) {
        fs.writeFileSync(path.join(skillsDir, `${skill.name}.md`), skill.content, 'utf8');
      }
    }
  }

  updateMemoryMd(botId: string, memoryMd: string): BotWorkspace {
    const workspace = this.loadBot(botId);
    fs.writeFileSync(path.join(this.botsDir, botId, 'MEMORY.md'), memoryMd, 'utf8');
    return { ...workspace, memoryMd };
  }

  updateSoulMd(botId: string, soulMd: string): BotWorkspace {
    const workspace = this.loadBot(botId);
    fs.writeFileSync(path.join(this.botsDir, botId, 'SOUL.md'), soulMd, 'utf8');
    return { ...workspace, soulMd };
  }

  getManifestMap(): Map<string, BotManifest> {
    const map = new Map<string, BotManifest>();
    for (const ws of this.loadAllBots()) {
      map.set(ws.manifest.id, ws.manifest);
    }
    return map;
  }

  private copyDirectoryRecursive(src: string, dest: string): void {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);
      if (entry.isDirectory()) {
        this.copyDirectoryRecursive(srcPath, destPath);
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }
}
