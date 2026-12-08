import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { webSessionStoreKey } from '../jumpserver/webSessionStore';
import {
  assetTrustKey,
  bastionDisplayName,
  parseAssetTrustOverlay,
  parseCachedJumpServerAsset,
  parseCachedJumpServerAssets,
  parseCachedJumpServerNode,
  parseCachedJumpServerNodes,
  parseJumpServerBastion,
  parseJumpServerBastionList,
  parseJumpServerSettings,
  type AssetCommandTrust,
  type CachedJumpServerAsset,
  type CachedJumpServerNode,
  type JumpServerBastion,
  type JumpServerSettings
} from './schema';

const BASTIONS_KEY = 'jumpserverManager.bastions';
const SETTINGS_KEY = 'jumpserverManager.settings';
const ASSETS_KEY = 'jumpserverManager.cachedAssets';
const NODES_KEY = 'jumpserverManager.cachedAssetNodes';
const ASSET_TRUST_KEY = 'jumpserverManager.assetTrust';
const PREFERRED_ACCOUNTS_KEY = 'jumpserverManager.preferredAccounts';
const PASSWORD_KEY = 'jumpserverManager.password';
const passwordKey = (id: string) => `jumpserverManager.password.${id}`;
const accessKeySecretKey = (id: string) => `jumpserverManager.accessKeySecret.${id}`;

export interface ExtensionMemento {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): Thenable<void>;
}

export interface SecretStore {
  get(key: string): Thenable<string | undefined>;
  store(key: string, value: string): Thenable<void>;
  delete(key: string): Thenable<void>;
}

/** Structural subset of `vscode.Uri`; keeps this module free of the vscode import. */
export interface CacheStorageUri {
  readonly fsPath: string;
}

function stampBastionId(rows: unknown, bastionId: string): unknown[] {
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      return row;
    }
    return { ...(row as Record<string, unknown>), bastionId };
  });
}

function parseCachedRows<T extends { raw: Record<string, unknown> }>(
  rows: unknown,
  parseRow: (value: unknown) => T
): T[] {
  if (!Array.isArray(rows)) {
    return [];
  }
  const parsed: T[] = [];
  for (const row of rows) {
    try {
      parsed.push(dropRaw(parseRow(row)));
    } catch {
      // Spec: drop rows that fail schema so one corrupt cache entry cannot block the tree.
    }
  }
  return parsed;
}

/**
 * `raw` is never read anywhere; retaining the original API payload (1-4 KB per
 * asset, tens of MB across 10k assets) in the memoized cache is pure waste.
 * Old caches may still carry it, so parse first, then drop the reference.
 */
function dropRaw<T extends { raw: Record<string, unknown> }>(row: T): T {
  if (Object.keys(row.raw).length === 0) {
    return row;
  }
  return { ...row, raw: {} };
}

export class JumpServerConfigManager {
  private readonly idFactory: () => string;
  private readonly storageUri: CacheStorageUri | undefined;
  private migrated?: Promise<void>;
  private legacyCacheMigration?: Promise<void>;
  private bastionsCache?: JumpServerBastion[];
  private assetsCache?: CachedJumpServerAsset[];
  private nodesCache?: CachedJumpServerNode[];
  /** Per-bastion parse cache for storageUri mode, invalidated on write/delete. */
  private readonly cachedAssetFiles = new Map<string, CachedJumpServerAsset[]>();
  private readonly cachedNodeFiles = new Map<string, CachedJumpServerNode[]>();
  private assetTrustCache?: Record<string, 'policy' | 'full'>;
  private preferredAccountsCache?: Record<string, string>;

  constructor(
    private readonly globalState: ExtensionMemento,
    private readonly secrets: SecretStore,
    options?: { idFactory?: () => string; storageUri?: CacheStorageUri }
  ) {
    this.idFactory = options?.idFactory ?? randomUUID;
    this.storageUri = options?.storageUri;
  }

  async listBastions(): Promise<JumpServerBastion[]> {
    await this.migrateIfNeeded();
    this.bastionsCache ??= parseJumpServerBastionList(this.globalState.get<unknown>(BASTIONS_KEY, []));
    return this.bastionsCache;
  }

  async getBastion(id: string): Promise<JumpServerBastion | undefined> {
    return (await this.listBastions()).find((item) => item.id === id);
  }

  async requireBastion(id: string): Promise<JumpServerBastion> {
    const bastion = await this.getBastion(id);
    if (!bastion) {
      throw new Error('JumpServer is not configured.');
    }
    return bastion;
  }

  async saveBastion(bastion: JumpServerBastion, password?: string, accessKeySecret?: string): Promise<void> {
    await this.migrateIfNeeded();
    const parsed = parseJumpServerBastion(bastion);
    const bastions = await this.listBastions();
    const index = bastions.findIndex((item) => item.id === parsed.id);
    const next = index === -1
      ? [...bastions, parsed]
      : bastions.map((item, itemIndex) => (itemIndex === index ? parsed : item));
    await this.globalState.update(BASTIONS_KEY, next);
    this.bastionsCache = undefined;
    if (password !== undefined) {
      await this.secrets.store(passwordKey(parsed.id), password);
    }
    if (accessKeySecret !== undefined) {
      await this.secrets.store(accessKeySecretKey(parsed.id), accessKeySecret);
    }
  }

  async deleteBastion(id: string): Promise<void> {
    await this.migrateIfNeeded();
    const bastions = (await this.listBastions()).filter((item) => item.id !== id);
    const trustPrefix = `${id}/`;
    const trust = Object.fromEntries(
      Object.entries(this.readAssetTrustOverlay()).filter(([key]) => !key.startsWith(trustPrefix))
    );
    const preferredAccounts = Object.fromEntries(
      Object.entries(this.readPreferredAccounts()).filter(([key]) => !key.startsWith(trustPrefix))
    );
    await this.globalState.update(BASTIONS_KEY, bastions);
    if (this.storageUri) {
      await this.ensureLegacyCacheMigration();
      await rm(this.assetsFilePath(id), { force: true });
      await rm(this.nodesFilePath(id), { force: true });
      this.cachedAssetFiles.delete(id);
      this.cachedNodeFiles.delete(id);
    } else {
      const assets = (await this.listCachedAssets()).filter((asset) => asset.bastionId !== id);
      const nodes = (await this.listCachedAssetNodes()).filter((node) => node.bastionId !== id);
      await this.globalState.update(ASSETS_KEY, assets);
      await this.globalState.update(NODES_KEY, nodes);
    }
    await this.globalState.update(ASSET_TRUST_KEY, trust);
    await this.globalState.update(PREFERRED_ACCOUNTS_KEY, preferredAccounts);
    this.bastionsCache = undefined;
    this.assetsCache = undefined;
    this.nodesCache = undefined;
    this.assetTrustCache = undefined;
    this.preferredAccountsCache = undefined;
    await this.secrets.delete(passwordKey(id));
    await this.secrets.delete(accessKeySecretKey(id));
    // The cached web-session cookie pair is a live credential; deleting the
    // bastion must not leave it behind in SecretStorage as an orphan.
    await this.secrets.delete(webSessionStoreKey(id));
  }

  async getSettings(): Promise<JumpServerSettings | undefined> {
    const [first] = await this.listBastions();
    if (!first) {
      return undefined;
    }
    return {
      baseUrl: first.baseUrl,
      orgId: first.orgId,
      username: first.username,
      verifyTls: first.verifyTls,
      updatedAt: first.updatedAt
    };
  }

  async requireSettings(): Promise<JumpServerSettings> {
    const settings = await this.getSettings();
    if (!settings) {
      throw new Error('JumpServer is not configured.');
    }
    return settings;
  }

  async saveSettings(settings: JumpServerSettings, password?: string): Promise<void> {
    await this.migrateIfNeeded();
    const parsed = parseJumpServerSettings(settings);
    const bastions = await this.listBastions();
    if (bastions.length === 0) {
      await this.saveBastion({
        id: this.idFactory(),
        name: bastionDisplayName('', parsed.baseUrl),
        baseUrl: parsed.baseUrl,
        orgId: parsed.orgId,
        username: parsed.username,
        verifyTls: parsed.verifyTls,
        authMode: 'password',
        accessKeyId: '',
        updatedAt: parsed.updatedAt
      }, password);
      return;
    }
    const first = bastions[0];
    await this.saveBastion({
      ...first,
      ...parsed,
      id: first.id,
      name: first.name
    }, password);
  }

  async deleteSettings(): Promise<void> {
    await this.migrateIfNeeded();
    for (const bastion of await this.listBastions()) {
      await this.secrets.delete(passwordKey(bastion.id));
      await this.secrets.delete(accessKeySecretKey(bastion.id));
      await this.secrets.delete(webSessionStoreKey(bastion.id));
    }
    await this.secrets.delete(PASSWORD_KEY);
    await this.globalState.update(BASTIONS_KEY, []);
    await this.globalState.update(ASSETS_KEY, undefined);
    await this.globalState.update(NODES_KEY, undefined);
    await this.globalState.update(SETTINGS_KEY, undefined);
    await this.globalState.update(ASSET_TRUST_KEY, undefined);
    await this.globalState.update(PREFERRED_ACCOUNTS_KEY, undefined);
    if (this.storageUri) {
      await rm(this.cacheDirectory(), { recursive: true, force: true });
    }
    this.cachedAssetFiles.clear();
    this.cachedNodeFiles.clear();
    this.bastionsCache = undefined;
    this.assetsCache = undefined;
    this.nodesCache = undefined;
    this.assetTrustCache = undefined;
    this.preferredAccountsCache = undefined;
  }

  async getPassword(id?: string): Promise<string | undefined> {
    await this.migrateIfNeeded();
    const bastionId = id ?? (await this.listBastions())[0]?.id;
    if (!bastionId) {
      return undefined;
    }
    return this.secrets.get(passwordKey(bastionId));
  }

  async getAccessKeySecret(id?: string): Promise<string | undefined> {
    await this.migrateIfNeeded();
    const bastionId = id ?? (await this.listBastions())[0]?.id;
    if (!bastionId) {
      return undefined;
    }
    return this.secrets.get(accessKeySecretKey(bastionId));
  }

  async requirePassword(id?: string): Promise<string> {
    const password = await this.getPassword(id);
    if (!password) {
      throw new Error('JumpServer password is not configured.');
    }
    return password;
  }

  async saveCachedAssets(bastionId: string, assets: CachedJumpServerAsset[]): Promise<void> {
    await this.migrateIfNeeded();
    // Persist raw as {} (schema defaults it): nothing reads it back, and the
    // original API blobs would bloat the cache and the next parse.
    const stamped = assets.map((asset) => ({
      ...asset,
      bastionId,
      raw: {}
    }));
    if (this.storageUri) {
      // Migrate before writing: otherwise a later migration could resurrect
      // the legacy snapshot on top of the data this refresh just wrote.
      await this.ensureLegacyCacheMigration();
      const parsed = parseCachedJumpServerAssets(stamped);
      await this.writeCacheFile(this.assetsFilePath(bastionId), parsed);
      this.cachedAssetFiles.set(bastionId, parsed);
      this.assetsCache = undefined;
      return;
    }
    const others = (await this.listCachedAssets()).filter((asset) => asset.bastionId !== bastionId);
    await this.globalState.update(ASSETS_KEY, parseCachedJumpServerAssets([...others, ...stamped]));
    this.assetsCache = undefined;
  }

  async listCachedAssets(bastionId?: string): Promise<CachedJumpServerAsset[]> {
    await this.migrateIfNeeded();
    if (this.storageUri) {
      return this.listCachedAssetsFromFiles(bastionId);
    }
    this.assetsCache ??= parseCachedRows(this.globalState.get<unknown[]>(ASSETS_KEY, []), parseCachedJumpServerAsset);
    const assets = this.assetsCache;
    return bastionId ? assets.filter((asset) => asset.bastionId === bastionId) : assets;
  }

  async saveCachedAssetNodes(bastionId: string, nodes: CachedJumpServerNode[]): Promise<void> {
    await this.migrateIfNeeded();
    const stamped = nodes.map((node) => ({
      ...node,
      bastionId,
      raw: {}
    }));
    if (this.storageUri) {
      await this.ensureLegacyCacheMigration();
      const parsed = parseCachedJumpServerNodes(stamped);
      await this.writeCacheFile(this.nodesFilePath(bastionId), parsed);
      this.cachedNodeFiles.set(bastionId, parsed);
      this.nodesCache = undefined;
      return;
    }
    const others = (await this.listCachedAssetNodes()).filter((node) => node.bastionId !== bastionId);
    await this.globalState.update(NODES_KEY, parseCachedJumpServerNodes([...others, ...stamped]));
    this.nodesCache = undefined;
  }

  async listCachedAssetNodes(bastionId?: string): Promise<CachedJumpServerNode[]> {
    await this.migrateIfNeeded();
    if (this.storageUri) {
      return this.listCachedNodesFromFiles(bastionId);
    }
    this.nodesCache ??= parseCachedRows(this.globalState.get<unknown[]>(NODES_KEY, []), parseCachedJumpServerNode);
    const nodes = this.nodesCache;
    return bastionId ? nodes.filter((node) => node.bastionId === bastionId) : nodes;
  }

  private async listCachedAssetsFromFiles(bastionId?: string): Promise<CachedJumpServerAsset[]> {
    await this.ensureLegacyCacheMigration();
    if (bastionId) {
      const cached = this.cachedAssetFiles.get(bastionId);
      if (cached) {
        return cached;
      }
      const loaded = await this.readCacheFile(this.assetsFilePath(bastionId), parseCachedJumpServerAsset);
      this.cachedAssetFiles.set(bastionId, loaded);
      return loaded;
    }
    const bastions = await this.listBastions();
    const assets: CachedJumpServerAsset[] = [];
    for (const bastion of bastions) {
      assets.push(...await this.listCachedAssetsFromFiles(bastion.id));
    }
    return assets;
  }

  private async listCachedNodesFromFiles(bastionId?: string): Promise<CachedJumpServerNode[]> {
    await this.ensureLegacyCacheMigration();
    if (bastionId) {
      const cached = this.cachedNodeFiles.get(bastionId);
      if (cached) {
        return cached;
      }
      const loaded = await this.readCacheFile(this.nodesFilePath(bastionId), parseCachedJumpServerNode);
      this.cachedNodeFiles.set(bastionId, loaded);
      return loaded;
    }
    const bastions = await this.listBastions();
    const nodes: CachedJumpServerNode[] = [];
    for (const bastion of bastions) {
      nodes.push(...await this.listCachedNodesFromFiles(bastion.id));
    }
    return nodes;
  }

  private cacheDirectory(): string {
    return join(this.storageUri!.fsPath, 'cache');
  }

  private assetsFilePath(bastionId: string): string {
    return join(this.cacheDirectory(), `assets-${bastionId}.json`);
  }

  private nodesFilePath(bastionId: string): string {
    return join(this.cacheDirectory(), `nodes-${bastionId}.json`);
  }

  private async readCacheFile<T extends { raw: Record<string, unknown> }>(
    path: string,
    parseRow: (value: unknown) => T
  ): Promise<T[]> {
    try {
      const raw = JSON.parse(await readFile(path, 'utf8')) as unknown;
      return parseCachedRows(raw, parseRow);
    } catch {
      // A missing or corrupt per-bastion cache only costs one refresh; it must
      // never take down the whole tree.
      return [];
    }
  }

  private async writeCacheFile(path: string, rows: unknown[]): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    // Per-write temporary names: two refreshes of the same bastion must not
    // delete or rename each other's half-written file.
    const tempPath = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, JSON.stringify(rows), 'utf8');
      // Rename is atomic on the destination filesystem: a crash mid-write must
      // not leave a truncated cache file the next launch cannot parse.
      await rename(tempPath, path);
    } finally {
      await rm(tempPath, { force: true });
    }
  }

  /**
   * The v0.2.2 cache lived under two globalState keys covering every bastion.
   * On first access with a storage directory, split it into per-bastion files
   * and clear the monolithic keys so later refreshes stop rewriting all rows.
   */
  private async ensureLegacyCacheMigration(): Promise<void> {
    if (!this.storageUri) {
      return;
    }
    this.legacyCacheMigration ??= this.migrateLegacyCaches();
    return this.legacyCacheMigration;
  }

  private async migrateLegacyCaches(): Promise<void> {
    const legacyAssets = parseCachedRows(
      this.globalState.get<unknown[]>(ASSETS_KEY, []),
      parseCachedJumpServerAsset
    );
    const legacyNodes = parseCachedRows(
      this.globalState.get<unknown[]>(NODES_KEY, []),
      parseCachedJumpServerNode
    );
    if (legacyAssets.length === 0 && legacyNodes.length === 0) {
      return;
    }
    const bastionIds = new Set<string>([
      ...legacyAssets.map((asset) => asset.bastionId),
      ...legacyNodes.map((node) => node.bastionId)
    ]);
    for (const bastionId of bastionIds) {
      await this.writeCacheFile(
        this.assetsFilePath(bastionId),
        parseCachedJumpServerAssets(legacyAssets.filter((asset) => asset.bastionId === bastionId))
      );
      await this.writeCacheFile(
        this.nodesFilePath(bastionId),
        parseCachedJumpServerNodes(legacyNodes.filter((node) => node.bastionId === bastionId))
      );
    }
    await this.globalState.update(ASSETS_KEY, undefined);
    await this.globalState.update(NODES_KEY, undefined);
    this.cachedAssetFiles.clear();
    this.cachedNodeFiles.clear();
  }

  /**
   * Synchronous on purpose: the authorization gate reads the trust level on
   * every tool invocation (VS Code Memento.get is a sync API). This key does
   * not take part in the legacy migration, so no migrateIfNeeded here.
   * Missing or corrupt entries resolve to 'none'.
   */
  resolveAssetTrust(bastionId: string, assetId: string): AssetCommandTrust {
    return this.readAssetTrustOverlay()[assetTrustKey(bastionId, assetId)] ?? 'none';
  }

  /** 'none' deletes the entry; 'policy' / 'full' write it. Read-modify-write of the whole map. */
  async setAssetTrust(bastionId: string, assetId: string, trust: AssetCommandTrust): Promise<void> {
    const overlay = { ...this.readAssetTrustOverlay() };
    const key = assetTrustKey(bastionId, assetId);
    if (trust === 'none') {
      delete overlay[key];
    } else {
      overlay[key] = trust;
    }
    await this.globalState.update(ASSET_TRUST_KEY, overlay);
    this.assetTrustCache = undefined;
  }

  async listAssetTrustOverrides(bastionId?: string): Promise<Record<string, 'policy' | 'full'>> {
    const overlay = this.readAssetTrustOverlay();
    if (bastionId === undefined) {
      return { ...overlay };
    }
    const prefix = `${bastionId}/`;
    const result: Record<string, 'policy' | 'full'> = {};
    for (const [key, trust] of Object.entries(overlay)) {
      if (key.startsWith(prefix)) {
        result[key] = trust;
      }
    }
    return result;
  }

  private readAssetTrustOverlay(): Record<string, 'policy' | 'full'> {
    this.assetTrustCache ??= parseAssetTrustOverlay(this.globalState.get<unknown>(ASSET_TRUST_KEY, {}));
    return this.assetTrustCache;
  }

  getPreferredAccountKey(bastionId: string, assetId: string): string | undefined {
    return this.readPreferredAccounts()[assetTrustKey(bastionId, assetId)];
  }

  async setPreferredAccountKey(bastionId: string, assetId: string, accountKey: string | undefined): Promise<void> {
    const next = { ...this.readPreferredAccounts() };
    const key = assetTrustKey(bastionId, assetId);
    if (!accountKey) {
      delete next[key];
    } else {
      next[key] = accountKey;
    }
    await this.globalState.update(PREFERRED_ACCOUNTS_KEY, next);
    this.preferredAccountsCache = undefined;
  }

  private readPreferredAccounts(): Record<string, string> {
    if (this.preferredAccountsCache) {
      return this.preferredAccountsCache;
    }
    const raw = this.globalState.get<unknown>(PREFERRED_ACCOUNTS_KEY, {});
    const parsed: Record<string, string> = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [key, value] of Object.entries(raw)) {
        if (typeof value === 'string' && value) {
          parsed[key] = value;
        }
      }
    }
    this.preferredAccountsCache = parsed;
    return parsed;
  }

  private migrateIfNeeded(): Promise<void> {
    this.migrated ??= this.runMigration();
    return this.migrated;
  }

  private async runMigration(): Promise<void> {
    const rawBastions = this.globalState.get<unknown | undefined>(BASTIONS_KEY, undefined);
    if (rawBastions !== undefined) {
      const parsed = parseJumpServerBastionList(rawBastions);
      if (parsed.length > 0) {
        return;
      }
      const legacy = this.readLegacySettings();
      if (!legacy) {
        return;
      }
      await this.migrateFromLegacy(legacy);
      return;
    }

    const legacy = this.readLegacySettings();
    if (legacy) {
      await this.migrateFromLegacy(legacy);
      return;
    }
    await this.globalState.update(BASTIONS_KEY, []);
    this.bastionsCache = undefined;
  }

  private readLegacySettings(): JumpServerSettings | undefined {
    const raw = this.globalState.get<unknown | undefined>(SETTINGS_KEY, undefined);
    if (raw === undefined || raw === null) {
      return undefined;
    }
    try {
      return parseJumpServerSettings(raw);
    } catch {
      return undefined;
    }
  }

  private async migrateFromLegacy(settings: JumpServerSettings): Promise<void> {
    const id = this.idFactory();
    const bastion = parseJumpServerBastion({
      id,
      name: bastionDisplayName('', settings.baseUrl),
      baseUrl: settings.baseUrl,
      orgId: settings.orgId,
      username: settings.username,
      verifyTls: settings.verifyTls,
      updatedAt: settings.updatedAt
    });
    const assets = parseCachedRows(
      stampBastionId(this.globalState.get<unknown>(ASSETS_KEY, []), id),
      parseCachedJumpServerAsset
    );
    const nodes = parseCachedRows(
      stampBastionId(this.globalState.get<unknown>(NODES_KEY, []), id),
      parseCachedJumpServerNode
    );

    await this.globalState.update(BASTIONS_KEY, [bastion]);
    const password = await this.secrets.get(PASSWORD_KEY);
    if (password !== undefined) {
      await this.secrets.store(passwordKey(id), password);
      await this.secrets.delete(PASSWORD_KEY);
    }
    await this.globalState.update(ASSETS_KEY, assets);
    await this.globalState.update(NODES_KEY, nodes);
    await this.globalState.update(SETTINGS_KEY, undefined);
    this.bastionsCache = undefined;
    this.assetsCache = undefined;
    this.nodesCache = undefined;
  }
}
