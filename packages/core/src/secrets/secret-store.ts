import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ConfigurableProviderNameSchema,
  DEFAULT_PROVIDER_ENDPOINTS,
  DEFAULT_PROVIDER_MODELS,
  ProviderConfigInputSchema,
  type ConfigurableProviderName,
  type MaskedProviderStatus,
  type ProviderConfigInput,
} from '@family-os/shared';

interface EncryptedBlob {
  iv: string;
  authTag: string;
  ciphertext: string;
  updatedAt: string;
}

interface EncryptedVaultFile {
  version: 1;
  cipher: 'aes-256-gcm';
  entries: Record<string, EncryptedBlob>;
}

export interface StoredProviderConfig {
  provider: ConfigurableProviderName;
  apiKey?: string;
  baseUrl: string;
  defaultModel: string;
  enabled: boolean;
  updatedAt: string;
}

export interface SecretStoreOptions {
  /**
   * Directory holding `secrets.enc.json` and (if no env/override key) `master.key`.
   * Defaults to `~/.family-os`.
   */
  dataDir?: string;
  /**
   * Explicit path override for the encrypted vault file.
   */
  secretsFilePath?: string;
  /**
   * Deterministic master key injected by Tauri, env (`FAMILY_OS_MASTER_KEY`), or tests.
   */
  masterKey?: string | Buffer;
}

const ALL_PROVIDERS: ConfigurableProviderName[] = [
  'anthropic',
  'openai',
  'gemini',
  'ollama',
];

function deriveKeyBytes(raw: string | Buffer): Buffer {
  if (Buffer.isBuffer(raw)) {
    if (raw.length === 32) return Buffer.from(raw);
    return crypto.createHash('sha256').update(raw).digest();
  }
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  return crypto.createHash('sha256').update(trimmed, 'utf8').digest();
}

export function maskApiKey(apiKey: string | undefined | null): string | null {
  if (!apiKey || apiKey.trim().length === 0) return null;
  const trimmed = apiKey.trim();
  if (trimmed.length <= 8) {
    return '••••••';
  }
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

/**
 * AES-256-GCM encrypted local secret store.
 *
 * Stores encrypted provider API keys & configuration in `<dataDir>/secrets.enc.json`.
 * Keyed via:
 *   1. Explicit `options.masterKey` (Tauri / test injection)
 *   2. `process.env.FAMILY_OS_MASTER_KEY`
 *   3. Dedicated local master key file `<dataDir>/master.key` (mode 0600)
 */
export class SecretStore {
  public readonly dataDir: string;
  public readonly secretsFilePath: string;
  private readonly explicitMasterKey?: string | Buffer;
  private masterKey: Buffer;

  constructor(options: SecretStoreOptions = {}) {
    this.dataDir = options.dataDir ?? path.join(os.homedir(), '.family-os');
    this.secretsFilePath =
      options.secretsFilePath ?? path.join(this.dataDir, 'secrets.enc.json');
    this.explicitMasterKey = options.masterKey;
    this.masterKey = this.resolveMasterKey(options.masterKey);
  }

  reloadMasterKey(): void {
    if (this.explicitMasterKey) {
      this.masterKey = deriveKeyBytes(this.explicitMasterKey);
      return;
    }
    this.masterKey = this.resolveMasterKey(undefined);
  }

  private resolveMasterKey(explicitKey?: string | Buffer): Buffer {
    if (explicitKey) {
      return deriveKeyBytes(explicitKey);
    }

    const envKey = process.env.FAMILY_OS_MASTER_KEY;
    if (envKey && envKey.trim().length > 0) {
      return deriveKeyBytes(envKey);
    }

    fs.mkdirSync(this.dataDir, { recursive: true });
    const keyFile = path.join(this.dataDir, 'master.key');
    if (fs.existsSync(keyFile)) {
      const existing = fs.readFileSync(keyFile, 'utf8').trim();
      if (existing.length > 0) {
        return deriveKeyBytes(existing);
      }
    }

    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(keyFile, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(keyFile, 0o600);
    } catch {
      // Best-effort on Windows filesystems where POSIX chmod bits are limited
    }
    return deriveKeyBytes(generated);
  }

  /**
   * Derives a dedicated HMAC signing key (e.g. for device bearer tokens) from the master key
   * without reusing the AES encryption key directly.
   */
  getSigningKey(purpose = 'device-token-signing'): Buffer {
    return crypto
      .createHmac('sha256', this.masterKey)
      .update(`family-os:${purpose}`)
      .digest();
  }

  /**
   * Derives a dedicated 32-byte domain-separated subkey from the master key
   * (e.g. for EncryptedVault AES-256-GCM file encryption).
   */
  deriveSubkey(purpose: string): Buffer {
    return crypto
      .createHmac('sha256', this.masterKey)
      .update(`family-os:subkey:${purpose}`)
      .digest();
  }

  private readVault(): EncryptedVaultFile {
    if (!fs.existsSync(this.secretsFilePath)) {
      return { version: 1, cipher: 'aes-256-gcm', entries: {} };
    }
    const raw = fs.readFileSync(this.secretsFilePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<EncryptedVaultFile>;
    return {
      version: 1,
      cipher: 'aes-256-gcm',
      entries: parsed.entries ?? {},
    };
  }

  private writeVault(vault: EncryptedVaultFile): void {
    fs.mkdirSync(path.dirname(this.secretsFilePath), { recursive: true });
    fs.writeFileSync(this.secretsFilePath, JSON.stringify(vault, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      fs.chmodSync(this.secretsFilePath, 0o600);
    } catch {
      // Best-effort on Windows
    }
  }

  setSecret(key: string, plaintext: string): void {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.masterKey, iv);
    const encrypted = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();

    const vault = this.readVault();
    vault.entries[key] = {
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
      ciphertext: encrypted.toString('base64'),
      updatedAt: new Date().toISOString(),
    };
    this.writeVault(vault);
  }

  getSecret(key: string): string | null {
    const vault = this.readVault();
    const blob = vault.entries[key];
    if (!blob) return null;

    const iv = Buffer.from(blob.iv, 'base64');
    const authTag = Buffer.from(blob.authTag, 'base64');
    const ciphertext = Buffer.from(blob.ciphertext, 'base64');

    const decipher = crypto.createDecipheriv('aes-256-gcm', this.masterKey, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  }

  hasSecret(key: string): boolean {
    const vault = this.readVault();
    return Object.prototype.hasOwnProperty.call(vault.entries, key);
  }

  deleteSecret(key: string): boolean {
    const vault = this.readVault();
    if (!Object.prototype.hasOwnProperty.call(vault.entries, key)) {
      return false;
    }
    delete vault.entries[key];
    this.writeVault(vault);
    return true;
  }

  // ---------------------------------------------------------------------------
  // AI Provider Configuration Helpers (Encrypted at Rest, Masked on Read)
  // ---------------------------------------------------------------------------

  private providerKey(provider: ConfigurableProviderName): string {
    return `provider:${provider}`;
  }

  getProviderConfig(provider: ConfigurableProviderName): StoredProviderConfig | null {
    const parsedProvider = ConfigurableProviderNameSchema.parse(provider);
    const raw = this.getSecret(this.providerKey(parsedProvider));
    if (!raw) return null;
    try {
      const data = JSON.parse(raw) as StoredProviderConfig;
      return {
        provider: parsedProvider,
        apiKey: data.apiKey,
        baseUrl: data.baseUrl || DEFAULT_PROVIDER_ENDPOINTS[parsedProvider],
        defaultModel: data.defaultModel || DEFAULT_PROVIDER_MODELS[parsedProvider],
        enabled: data.enabled ?? true,
        updatedAt: data.updatedAt ?? new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }

  setProviderConfig(input: ProviderConfigInput): MaskedProviderStatus {
    const parsed = ProviderConfigInputSchema.parse(input);
    const existing = this.getProviderConfig(parsed.provider);

    const apiKey =
      parsed.provider === 'ollama'
        ? undefined
        : parsed.apiKey !== undefined && parsed.apiKey.trim().length > 0
          ? parsed.apiKey.trim()
          : existing?.apiKey;

    if (parsed.provider !== 'ollama' && !apiKey) {
      throw new Error(`Provider "${parsed.provider}" requires a non-empty apiKey.`);
    }

    const baseUrl = (
      parsed.baseUrl ??
      existing?.baseUrl ??
      DEFAULT_PROVIDER_ENDPOINTS[parsed.provider]
    ).replace(/\/+$/, '');

    const defaultModel =
      parsed.defaultModel ??
      existing?.defaultModel ??
      DEFAULT_PROVIDER_MODELS[parsed.provider];

    const record: StoredProviderConfig = {
      provider: parsed.provider,
      apiKey,
      baseUrl,
      defaultModel,
      enabled: parsed.enabled ?? true,
      updatedAt: new Date().toISOString(),
    };

    this.setSecret(this.providerKey(parsed.provider), JSON.stringify(record));
    return this.toMaskedStatus(parsed.provider, record);
  }

  deleteProviderConfig(provider: ConfigurableProviderName): boolean {
    const parsed = ConfigurableProviderNameSchema.parse(provider);
    return this.deleteSecret(this.providerKey(parsed));
  }

  listMaskedProviders(): MaskedProviderStatus[] {
    return ALL_PROVIDERS.map((provider) => {
      const cfg = this.getProviderConfig(provider);
      return this.toMaskedStatus(provider, cfg);
    });
  }

  private toMaskedStatus(
    provider: ConfigurableProviderName,
    cfg: StoredProviderConfig | null
  ): MaskedProviderStatus {
    const configured =
      cfg !== null && (provider === 'ollama' ? Boolean(cfg.baseUrl) : Boolean(cfg.apiKey));
    return {
      provider,
      configured,
      enabled: cfg ? cfg.enabled : false,
      baseUrl: cfg?.baseUrl ?? DEFAULT_PROVIDER_ENDPOINTS[provider],
      defaultModel: cfg?.defaultModel ?? DEFAULT_PROVIDER_MODELS[provider],
      maskedKey: provider === 'ollama' ? null : maskApiKey(cfg?.apiKey),
      updatedAt: cfg?.updatedAt ?? null,
    };
  }
}
