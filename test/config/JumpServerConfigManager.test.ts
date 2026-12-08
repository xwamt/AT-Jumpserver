import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { JumpServerConfigManager, type ExtensionMemento, type SecretStore } from '../../src/config/JumpServerConfigManager';
import type { CachedJumpServerAsset, CachedJumpServerNode, JumpServerBastion, JumpServerSettings } from '../../src/config/schema';

const tempCacheDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempCacheDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempCacheDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'jms-cache-test-'));
  tempCacheDirs.push(dir);
  return dir;
}

class MemoryMemento implements ExtensionMemento {
  data = new Map<string, unknown>();

  get<T>(key: string, defaultValue: T): T {
    return (this.data.has(key) ? this.data.get(key) : defaultValue) as T;
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) {
      this.data.delete(key);
    } else {
      this.data.set(key, value);
    }
  }
}

class MemorySecretStore implements SecretStore {
  data = new Map<string, string>();

  async get(key: string): Promise<string | undefined> {
    return this.data.get(key);
  }

  async store(key: string, value: string): Promise<void> {
    this.data.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
}

function settings(overrides: Partial<JumpServerSettings> = {}): JumpServerSettings {
  return {
    baseUrl: 'https://jumpserver.example.com',
    orgId: '',
    username: 'alan',
    verifyTls: true,
    updatedAt: 1,
    ...overrides
  };
}

function bastion(overrides: Partial<JumpServerBastion> = {}): JumpServerBastion {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    name: 'Prod',
    baseUrl: 'https://prod.example.com',
    orgId: '',
    username: 'alan',
    verifyTls: true,
    ...overrides,
    authMode: overrides.authMode ?? 'password',
    accessKeyId: overrides.accessKeyId ?? '',
    updatedAt: overrides.updatedAt ?? 1
  };
}

function asset(overrides: Partial<CachedJumpServerAsset> = {}): CachedJumpServerAsset {
  return {
    id: 'asset-1',
    name: 'web-1',
    address: '10.0.0.10',
    platform: 'Linux',
    category: 'host',
    type: 'server',
    zoneName: 'prod-zone',
    nodePath: ['Production', 'Web'],
    protocolNames: ['ssh'],
    raw: {},
    ...overrides,
    bastionId: overrides.bastionId ?? 'b1'
  };
}

function node(overrides: Partial<CachedJumpServerNode> = {}): CachedJumpServerNode {
  return {
    id: 'node-web',
    name: 'Web',
    path: ['Production', 'Web'],
    assetIds: ['asset-1'],
    raw: {},
    ...overrides,
    bastionId: overrides.bastionId ?? 'b1'
  };
}

function legacyAsset() {
  return {
    id: 'asset-1',
    name: 'web-1',
    address: '10.0.0.10',
    platform: 'Linux',
    category: 'host',
    type: 'server',
    zoneName: 'prod-zone',
    nodePath: ['Production', 'Web'],
    protocolNames: ['ssh'],
    raw: {}
  };
}

describe('JumpServerConfigManager', () => {
  it('stores a bastion in global state and password in SecretStorage', async () => {
    const globalState = new MemoryMemento();
    const secrets = new MemorySecretStore();
    const manager = new JumpServerConfigManager(globalState, secrets);
    const saved = bastion();

    await manager.saveBastion(saved, 'super-secret');

    expect(await manager.listBastions()).toEqual([expect.objectContaining(saved)]);
    expect(await manager.requirePassword(saved.id)).toBe('super-secret');
    expect(JSON.stringify(globalState.data.get('jumpserverManager.bastions'))).not.toContain('super-secret');
  });

  it('deletes one bastion and its password', async () => {
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore());
    const saved = bastion();

    await manager.saveBastion(saved, 'super-secret');
    await manager.deleteBastion(saved.id);

    expect(await manager.listBastions()).toEqual([]);
    await expect(manager.requirePassword(saved.id)).rejects.toThrow('JumpServer password is not configured.');
  });

  it('deletes the cached web session secret with the bastion', async () => {
    const secrets = new MemorySecretStore();
    const manager = new JumpServerConfigManager(new MemoryMemento(), secrets);
    const saved = bastion();

    await manager.saveBastion(saved, 'super-secret');
    secrets.data.set(`jumpserver.webSession.${saved.id}`, '{"cookies":[{"name":"sessionid","value":"live"}]}');

    await manager.deleteBastion(saved.id);

    expect(secrets.data.has(`jumpserver.webSession.${saved.id}`)).toBe(false);
  });

  it('stores Access Key credentials in SecretStorage and deletes them with the bastion', async () => {
    const secrets = new MemorySecretStore();
    const manager = new JumpServerConfigManager(new MemoryMemento(), secrets);
    const saved = bastion({ authMode: 'accessKey', accessKeyId: 'ak-123' });

    await manager.saveBastion(saved, undefined, 'access-secret-value');

    expect(await manager.getAccessKeySecret(saved.id)).toBe('access-secret-value');
    expect(JSON.stringify([...secrets.data.values()])).toContain('access-secret-value');

    await manager.deleteBastion(saved.id);

    expect(secrets.data.has(`jumpserverManager.accessKeySecret.${saved.id}`)).toBe(false);
  });

  it('deleteSettings clears every bastion web session secret', async () => {
    const secrets = new MemorySecretStore();
    const manager = new JumpServerConfigManager(new MemoryMemento(), secrets);
    const firstId = '11111111-1111-1111-1111-111111111111';
    const secondId = '22222222-2222-2222-2222-222222222222';
    await manager.saveBastion(bastion({ id: firstId }), 'pw-1');
    await manager.saveBastion(bastion({ id: secondId }), 'pw-2');
    secrets.data.set(`jumpserver.webSession.${firstId}`, '{}');
    secrets.data.set(`jumpserver.webSession.${secondId}`, '{}');

    await manager.deleteSettings();

    expect(secrets.data.size).toBe(0);
  });

  it('drops raw asset payloads instead of persisting or caching them', async () => {
    const globalState = new MemoryMemento();
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore());

    await manager.saveCachedAssets('b1', [
      asset({ raw: { id: 'asset-1', token: 'secret-token', comment: 'huge-api-blob' } })
    ]);

    expect(await manager.listCachedAssets()).toEqual([asset({ raw: {} })]);
    const persisted = JSON.stringify(globalState.data.get('jumpserverManager.cachedAssets'));
    expect(persisted).not.toContain('secret-token');
    expect(persisted).not.toContain('huge-api-blob');
  });

  it('drops raw node payloads instead of persisting or caching them', async () => {
    const globalState = new MemoryMemento();
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore());

    await manager.saveCachedAssetNodes('b1', [
      node({ raw: { id: 'node-web', cookie: 'secret-cookie', meta: 'huge-api-blob' } })
    ]);

    expect(await manager.listCachedAssetNodes()).toEqual([node({ raw: {} })]);
    const persisted = JSON.stringify(globalState.data.get('jumpserverManager.cachedAssetNodes'));
    expect(persisted).not.toContain('secret-cookie');
    expect(persisted).not.toContain('huge-api-blob');
  });

  it('parses an old cache that still carries raw blobs and drops them from memory', async () => {
    const globalState = new MemoryMemento();
    const existing = bastion();
    await globalState.update('jumpserverManager.bastions', [existing]);
    await globalState.update('jumpserverManager.cachedAssets', [
      asset({ id: 'asset-1', bastionId: existing.id, raw: { legacy: 'x'.repeat(4096) } })
    ]);
    await globalState.update('jumpserverManager.cachedAssetNodes', [
      node({ id: 'node-web', bastionId: existing.id, raw: { legacy: 'y'.repeat(4096) } })
    ]);
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore());

    expect(await manager.listCachedAssets()).toEqual([
      expect.objectContaining({ id: 'asset-1', raw: {} })
    ]);
    expect(await manager.listCachedAssetNodes()).toEqual([
      expect.objectContaining({ id: 'node-web', raw: {} })
    ]);
  });

  it('legacy saveSettings creates the first bastion', async () => {
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore(), {
      idFactory: () => 'cccccccc-cccc-cccc-cccc-cccccccccccc'
    });
    await manager.saveSettings(settings(), 'super-secret');
    expect(await manager.listBastions()).toHaveLength(1);
    expect(await manager.requirePassword('cccccccc-cccc-cccc-cccc-cccccccccccc')).toBe('super-secret');
  });

  it('migrates singleton settings into one bastion and moves the password', async () => {
    const globalState = new MemoryMemento();
    const secrets = new MemorySecretStore();
    await globalState.update('jumpserverManager.settings', settings());
    await secrets.store('jumpserverManager.password', 'super-secret');
    await globalState.update('jumpserverManager.cachedAssets', [legacyAsset()]);
    const manager = new JumpServerConfigManager(globalState, secrets, {
      idFactory: () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    });

    const bastions = await manager.listBastions();
    expect(bastions).toHaveLength(1);
    expect(bastions[0]).toMatchObject({
      id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      username: 'alan',
      baseUrl: 'https://jumpserver.example.com'
    });
    expect(await manager.requirePassword('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).toBe('super-secret');
    expect(await secrets.get('jumpserverManager.password')).toBeUndefined();
    expect(globalState.data.has('jumpserverManager.settings')).toBe(false);
    expect(await manager.listCachedAssets('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).toEqual([
      expect.objectContaining({ id: 'asset-1', bastionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' })
    ]);
  });

  it('re-stamps a helper default bastionId during migration', async () => {
    const globalState = new MemoryMemento();
    const secrets = new MemorySecretStore();
    await globalState.update('jumpserverManager.settings', settings());
    await secrets.store('jumpserverManager.password', 'super-secret');
    await globalState.update('jumpserverManager.cachedAssets', [asset({ id: 'asset-1' })]);
    await globalState.update('jumpserverManager.cachedAssetNodes', [node({ id: 'node-web' })]);
    const manager = new JumpServerConfigManager(globalState, secrets, {
      idFactory: () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    });

    expect(await manager.listCachedAssets('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).toEqual([
      expect.objectContaining({ id: 'asset-1', bastionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' })
    ]);
    expect(await manager.listCachedAssetNodes('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).toEqual([
      expect.objectContaining({ id: 'node-web', bastionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' })
    ]);
  });

  it('saves and deletes one bastion without touching another', async () => {
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore(), {
      idFactory: () => 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
    });
    await manager.saveBastion({
      id: '11111111-1111-1111-1111-111111111111',
      name: 'Prod',
      baseUrl: 'https://prod.example.com',
      orgId: '',
      username: 'alan',
      verifyTls: true,
      authMode: 'password',
      accessKeyId: '',
      updatedAt: 1
    }, 'prod-secret');
    await manager.saveBastion({
      id: '22222222-2222-2222-2222-222222222222',
      name: 'Test',
      baseUrl: 'https://test.example.com',
      orgId: '',
      username: 'bob',
      verifyTls: true,
      authMode: 'password',
      accessKeyId: '',
      updatedAt: 1
    }, 'test-secret');
    await manager.saveCachedAssets('11111111-1111-1111-1111-111111111111', [
      asset({ id: 'a', bastionId: '11111111-1111-1111-1111-111111111111' })
    ]);

    await manager.deleteBastion('11111111-1111-1111-1111-111111111111');

    expect(await manager.listBastions()).toEqual([
      expect.objectContaining({ id: '22222222-2222-2222-2222-222222222222' })
    ]);
    expect(await manager.listCachedAssets()).toEqual([]);
    await expect(manager.requirePassword('22222222-2222-2222-2222-222222222222')).resolves.toBe('test-secret');
  });

  it('lists all cached assets or filters by bastion id', async () => {
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore());
    await manager.saveCachedAssets('b1', [asset({ id: 'a', bastionId: 'b1' })]);
    await manager.saveCachedAssets('b2', [asset({ id: 'b', bastionId: 'b2' })]);

    expect(await manager.listCachedAssets()).toEqual([
      expect.objectContaining({ id: 'a', bastionId: 'b1' }),
      expect.objectContaining({ id: 'b', bastionId: 'b2' })
    ]);
    expect(await manager.listCachedAssets('b1')).toEqual([
      expect.objectContaining({ id: 'a', bastionId: 'b1' })
    ]);
  });

  it('replaces only the given bastion cached assets', async () => {
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore());
    await manager.saveCachedAssets('b1', [asset({ id: 'a' })]);
    await manager.saveCachedAssets('b2', [asset({ id: 'b', bastionId: 'b2' })]);
    await manager.saveCachedAssets('b1', [asset({ id: 'c' })]);

    expect(await manager.listCachedAssets()).toEqual([
      expect.objectContaining({ id: 'b', bastionId: 'b2' }),
      expect.objectContaining({ id: 'c', bastionId: 'b1' })
    ]);
  });

  it('stamps bastionId on cached assets before parse', async () => {
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore());

    await manager.saveCachedAssets('b1', [asset({ bastionId: '' })]);
    await manager.saveCachedAssetNodes('b1', [node({ bastionId: '' })]);

    expect(await manager.listCachedAssets('b1')).toEqual([
      expect.objectContaining({ id: 'asset-1', bastionId: 'b1' })
    ]);
    expect(await manager.listCachedAssetNodes('b1')).toEqual([
      expect.objectContaining({ id: 'node-web', bastionId: 'b1' })
    ]);
  });

  it('lists all cached nodes or filters by bastion id', async () => {
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore());
    await manager.saveCachedAssetNodes('b1', [node({ id: 'n1', bastionId: 'b1' })]);
    await manager.saveCachedAssetNodes('b2', [node({ id: 'n2', bastionId: 'b2' })]);

    expect(await manager.listCachedAssetNodes()).toEqual([
      expect.objectContaining({ id: 'n1', bastionId: 'b1' }),
      expect.objectContaining({ id: 'n2', bastionId: 'b2' })
    ]);
    expect(await manager.listCachedAssetNodes('b1')).toEqual([
      expect.objectContaining({ id: 'n1', bastionId: 'b1' })
    ]);
  });

  it('throws when bastion or password is missing', async () => {
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore());
    const missingId = '11111111-1111-1111-1111-111111111111';

    await expect(manager.requireBastion(missingId)).rejects.toThrow('JumpServer is not configured.');
    await expect(manager.requirePassword(missingId)).rejects.toThrow('JumpServer password is not configured.');
    await expect(manager.requireSettings()).rejects.toThrow('JumpServer is not configured.');
    await expect(manager.requirePassword()).rejects.toThrow('JumpServer password is not configured.');
  });

  it('does not re-migrate when bastions already exist', async () => {
    const globalState = new MemoryMemento();
    const secrets = new MemorySecretStore();
    const existing = bastion({
      id: '11111111-1111-1111-1111-111111111111',
      name: 'Prod'
    });
    await globalState.update('jumpserverManager.bastions', [existing]);
    await globalState.update('jumpserverManager.settings', settings());
    await secrets.store('jumpserverManager.password', 'legacy-secret');
    const manager = new JumpServerConfigManager(globalState, secrets, {
      idFactory: () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    });

    expect(await manager.listBastions()).toEqual([
      expect.objectContaining({ id: existing.id, name: 'Prod' })
    ]);
    expect(globalState.data.has('jumpserverManager.settings')).toBe(true);
    expect(await secrets.get('jumpserverManager.password')).toBe('legacy-secret');
  });

  it('does not re-migrate an empty bastion list after legacy settings are gone', async () => {
    const globalState = new MemoryMemento();
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore(), {
      idFactory: () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    });
    await globalState.update('jumpserverManager.bastions', []);

    expect(await manager.listBastions()).toEqual([]);
    expect(globalState.data.get('jumpserverManager.bastions')).toEqual([]);
  });

  it('writes an empty bastion list when nothing is stored', async () => {
    const globalState = new MemoryMemento();
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore());

    expect(await manager.listBastions()).toEqual([]);
    expect(globalState.data.get('jumpserverManager.bastions')).toEqual([]);
  });

  it('drops invalid cache rows during migration and still deletes legacy settings', async () => {
    const globalState = new MemoryMemento();
    const secrets = new MemorySecretStore();
    const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    await globalState.update('jumpserverManager.settings', settings());
    await secrets.store('jumpserverManager.password', 'super-secret');
    await globalState.update('jumpserverManager.cachedAssets', [
      legacyAsset(),
      { not: 'an asset' }
    ]);
    await globalState.update('jumpserverManager.cachedAssetNodes', [
      {
        id: 'node-web',
        name: 'Web',
        path: ['Production', 'Web'],
        assetIds: ['asset-1'],
        raw: {}
      },
      { id: '' }
    ]);
    const manager = new JumpServerConfigManager(globalState, secrets, {
      idFactory: () => id
    });

    await manager.listBastions();

    expect(await manager.listCachedAssets(id)).toEqual([
      expect.objectContaining({ id: 'asset-1', bastionId: id })
    ]);
    expect(await manager.listCachedAssetNodes(id)).toEqual([
      expect.objectContaining({ id: 'node-web', bastionId: id })
    ]);
    expect(globalState.data.has('jumpserverManager.settings')).toBe(false);
    expect(await secrets.get('jumpserverManager.password')).toBeUndefined();
    await expect(manager.listCachedAssets()).resolves.toEqual([
      expect.objectContaining({ id: 'asset-1', bastionId: id })
    ]);
  });

  it('memoizes parsed cached assets so a corrupted memento does not affect later reads', async () => {
    const globalState = new MemoryMemento();
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore());
    await manager.saveCachedAssets('b1', [asset({ id: 'a' })]);
    const first = await manager.listCachedAssets();
    expect(first).toEqual([expect.objectContaining({ id: 'a', bastionId: 'b1' })]);

    await globalState.update('jumpserverManager.cachedAssets', 'garbage');

    expect(await manager.listCachedAssets()).toEqual(first);
    expect(await manager.listCachedAssets('b1')).toEqual(first);
  });

  it('invalidates the asset memo when a new snapshot is saved', async () => {
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore());
    await manager.saveCachedAssets('b1', [asset({ id: 'a' })]);
    await manager.listCachedAssets();

    await manager.saveCachedAssets('b1', [asset({ id: 'c' })]);

    expect(await manager.listCachedAssets()).toEqual([
      expect.objectContaining({ id: 'c', bastionId: 'b1' })
    ]);
  });

  it('memoizes parsed cached nodes so a corrupted memento does not affect later reads', async () => {
    const globalState = new MemoryMemento();
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore());
    await manager.saveCachedAssetNodes('b1', [node({ id: 'n1' })]);
    const first = await manager.listCachedAssetNodes();
    expect(first).toEqual([expect.objectContaining({ id: 'n1', bastionId: 'b1' })]);

    await globalState.update('jumpserverManager.cachedAssetNodes', 'garbage');

    expect(await manager.listCachedAssetNodes()).toEqual(first);
    expect(await manager.listCachedAssetNodes('b1')).toEqual(first);
  });

  it('invalidates the node memo when a new snapshot is saved', async () => {
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore());
    await manager.saveCachedAssetNodes('b1', [node({ id: 'n1' })]);
    await manager.listCachedAssetNodes();

    await manager.saveCachedAssetNodes('b1', [node({ id: 'n2' })]);

    expect(await manager.listCachedAssetNodes()).toEqual([
      expect.objectContaining({ id: 'n2', bastionId: 'b1' })
    ]);
  });

  it('memoizes bastions after the first list and does not re-run migration or parse', async () => {
    const globalState = new MemoryMemento();
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore());
    const saved = bastion();
    await manager.saveBastion(saved);
    const first = await manager.listBastions();
    expect(first).toEqual([expect.objectContaining({ id: saved.id })]);

    await globalState.update('jumpserverManager.bastions', 'garbage');

    expect(await manager.listBastions()).toEqual(first);

    const second = bastion({ id: '22222222-2222-2222-2222-222222222222', name: 'Test' });
    await manager.saveBastion(second);
    expect(await manager.listBastions()).toEqual([
      expect.objectContaining({ id: saved.id }),
      expect.objectContaining({ id: second.id })
    ]);
  });

  it('defaults every asset to untrusted and persists non-default levels', async () => {
    const globalState = new MemoryMemento();
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore());

    expect(manager.resolveAssetTrust('b1', 'a1')).toBe('none');

    await manager.setAssetTrust('b1', 'a1', 'full');
    expect(manager.resolveAssetTrust('b1', 'a1')).toBe('full');
    expect(globalState.data.get('jumpserverManager.assetTrust')).toEqual({ 'b1/a1': 'full' });

    await manager.setAssetTrust('b1', 'a1', 'none');
    expect(globalState.data.get('jumpserverManager.assetTrust')).toEqual({});
    expect(manager.resolveAssetTrust('b1', 'a1')).toBe('none');
  });

  it('keeps trust across an asset cache refresh', async () => {
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore());
    await manager.setAssetTrust('b1', 'a1', 'policy');

    await manager.saveCachedAssets('b1', [asset({ id: 'a1', bastionId: 'b1' })]);
    await manager.saveCachedAssets('b1', []);

    expect(manager.resolveAssetTrust('b1', 'a1')).toBe('policy');
  });

  it('tracks the same assetId independently on two bastions', async () => {
    const globalState = new MemoryMemento();
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore());

    await manager.setAssetTrust('b1', 'a1', 'full');
    await manager.setAssetTrust('b2', 'a1', 'policy');

    expect(manager.resolveAssetTrust('b1', 'a1')).toBe('full');
    expect(manager.resolveAssetTrust('b2', 'a1')).toBe('policy');

    await manager.setAssetTrust('b1', 'a1', 'none');

    expect(manager.resolveAssetTrust('b1', 'a1')).toBe('none');
    expect(manager.resolveAssetTrust('b2', 'a1')).toBe('policy');
    expect(globalState.data.get('jumpserverManager.assetTrust')).toEqual({ 'b2/a1': 'policy' });
  });

  it('deleteBastion clears only that bastion trust entries', async () => {
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore());
    await manager.saveBastion(bastion({ id: '11111111-1111-1111-1111-111111111111' }));
    await manager.setAssetTrust('11111111-1111-1111-1111-111111111111', 'a1', 'full');
    await manager.setAssetTrust('22222222-2222-2222-2222-222222222222', 'a1', 'full');

    await manager.deleteBastion('11111111-1111-1111-1111-111111111111');

    expect(manager.resolveAssetTrust('11111111-1111-1111-1111-111111111111', 'a1')).toBe('none');
    expect(manager.resolveAssetTrust('22222222-2222-2222-2222-222222222222', 'a1')).toBe('full');
  });

  it('deleteSettings clears the whole trust overlay', async () => {
    const globalState = new MemoryMemento();
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore());
    await manager.setAssetTrust('b1', 'a1', 'full');

    await manager.deleteSettings();

    expect(globalState.data.get('jumpserverManager.assetTrust')).toBeUndefined();
  });

  it('writes each bastion cache to its own file and leaves sibling files untouched', async () => {
    const dir = await tempCacheDir();
    const firstId = '11111111-1111-1111-1111-111111111111';
    const secondId = '22222222-2222-2222-2222-222222222222';
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore(), {
      storageUri: { fsPath: dir }
    });
    await manager.saveBastion(bastion({ id: firstId }));
    await manager.saveBastion(bastion({ id: secondId }));

    await manager.saveCachedAssets(firstId, [asset({ id: 'asset-a', bastionId: firstId })]);
    await manager.saveCachedAssets(secondId, [asset({ id: 'asset-b', bastionId: secondId })]);
    const secondFile = join(dir, 'cache', `assets-${secondId}.json`);
    const secondBefore = await readFile(secondFile, 'utf8');

    await manager.saveCachedAssets(firstId, [asset({ id: 'asset-a2', bastionId: firstId })]);

    expect(await readFile(secondFile, 'utf8')).toBe(secondBefore);
    expect(JSON.parse(await readFile(join(dir, 'cache', `assets-${firstId}.json`), 'utf8'))).toEqual([
      expect.objectContaining({ id: 'asset-a2', bastionId: firstId })
    ]);
    await expect(manager.listCachedAssets()).resolves.toHaveLength(2);
    await expect(manager.listCachedAssets(secondId)).resolves.toEqual([
      expect.objectContaining({ id: 'asset-b', bastionId: secondId })
    ]);
  });

  it('migrates legacy cache before a refresh so old data cannot overwrite the new snapshot', async () => {
    const dir = await tempCacheDir();
    const bastionId = '11111111-1111-1111-1111-111111111111';
    const globalState = new MemoryMemento();
    globalState.data.set('jumpserverManager.cachedAssets', [
      asset({ id: 'legacy-asset', bastionId })
    ]);
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore(), {
      storageUri: { fsPath: dir }
    });
    await manager.saveBastion(bastion({ id: bastionId }));
    // A refresh of this bastion writes the fresh snapshot first; a later
    // lazy migration must not resurrect the legacy row on top of it.
    await manager.saveCachedAssets(bastionId, [asset({ id: 'fresh-asset', bastionId })]);

    await expect(manager.listCachedAssets(bastionId)).resolves.toEqual([
      expect.objectContaining({ id: 'fresh-asset' })
    ]);
    expect(globalState.data.has('jumpserverManager.cachedAssets')).toBe(false);
  });

  it('uses a unique temporary file so concurrent cache writes cannot corrupt each other', async () => {
    const dir = await tempCacheDir();
    const bastionId = '11111111-1111-1111-1111-111111111111';
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore(), {
      storageUri: { fsPath: dir }
    });
    await manager.saveBastion(bastion({ id: bastionId }));

    await Promise.all([
      manager.saveCachedAssets(bastionId, [asset({ id: 'batch-a', bastionId })]),
      manager.saveCachedAssets(bastionId, [asset({ id: 'batch-b', bastionId })])
    ]);

    const rows = JSON.parse(await readFile(join(dir, 'cache', `assets-${bastionId}.json`), 'utf8')) as Array<{ id: string }>;
    expect(['batch-a', 'batch-b']).toContain(rows[0].id);
    const leftovers = (await import('node:fs/promises')).readdir(join(dir, 'cache'));
    expect((await leftovers).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('migrates the legacy globalState cache into per-bastion files and clears the old keys', async () => {
    const dir = await tempCacheDir();
    const bastionId = '11111111-1111-1111-1111-111111111111';
    const globalState = new MemoryMemento();
    globalState.data.set('jumpserverManager.cachedAssets', [asset({ id: 'legacy-asset', bastionId })]);
    globalState.data.set('jumpserverManager.cachedAssetNodes', [node({ id: 'legacy-node', bastionId })]);
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore(), {
      storageUri: { fsPath: dir }
    });
    await manager.saveBastion(bastion({ id: bastionId }));

    await expect(manager.listCachedAssets()).resolves.toEqual([
      expect.objectContaining({ id: 'legacy-asset', bastionId })
    ]);
    expect(globalState.data.has('jumpserverManager.cachedAssets')).toBe(false);
    expect(globalState.data.has('jumpserverManager.cachedAssetNodes')).toBe(false);
    expect(JSON.parse(await readFile(join(dir, 'cache', `assets-${bastionId}.json`), 'utf8'))).toEqual([
      expect.objectContaining({ id: 'legacy-asset' })
    ]);
    expect(JSON.parse(await readFile(join(dir, 'cache', `nodes-${bastionId}.json`), 'utf8'))).toEqual([
      expect.objectContaining({ id: 'legacy-node' })
    ]);
  });

  it('deletes a bastion cache file with the bastion', async () => {
    const dir = await tempCacheDir();
    const bastionId = '11111111-1111-1111-1111-111111111111';
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore(), {
      storageUri: { fsPath: dir }
    });
    await manager.saveBastion(bastion({ id: bastionId }));
    await manager.saveCachedAssets(bastionId, [asset({ id: 'asset-a', bastionId })]);

    await manager.deleteBastion(bastionId);

    await expect(readFile(join(dir, 'cache', `assets-${bastionId}.json`), 'utf8')).rejects.toThrow();
  });

  it('lists overrides optionally filtered by bastion', async () => {
    const manager = new JumpServerConfigManager(new MemoryMemento(), new MemorySecretStore());
    await manager.setAssetTrust('b1', 'a1', 'full');
    await manager.setAssetTrust('b2', 'a1', 'policy');

    await expect(manager.listAssetTrustOverrides()).resolves.toEqual({ 'b1/a1': 'full', 'b2/a1': 'policy' });
    await expect(manager.listAssetTrustOverrides('b2')).resolves.toEqual({ 'b2/a1': 'policy' });
  });

  it('resolves trust from a corrupt overlay as none', () => {
    const globalState = new MemoryMemento();
    globalState.data.set('jumpserverManager.assetTrust', { 'b1/a1': 'yes', junk: 42 });
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore());
    expect(manager.resolveAssetTrust('b1', 'a1')).toBe('none');
  });

  it('drops corrupt cached rows when listing after bastions already exist', async () => {
    const globalState = new MemoryMemento();
    const existing = bastion();
    await globalState.update('jumpserverManager.bastions', [existing]);
    await globalState.update('jumpserverManager.cachedAssets', [
      asset({ id: 'asset-1', bastionId: existing.id }),
      { bad: true }
    ]);
    await globalState.update('jumpserverManager.cachedAssetNodes', [
      node({ id: 'node-web', bastionId: existing.id }),
      { id: '' }
    ]);
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore());

    expect(await manager.listCachedAssets()).toEqual([
      expect.objectContaining({ id: 'asset-1', bastionId: existing.id })
    ]);
    expect(await manager.listCachedAssetNodes()).toEqual([
      expect.objectContaining({ id: 'node-web', bastionId: existing.id })
    ]);
  });

  it('persists and clears preferred account keys per bastion and asset', async () => {
    const globalState = new MemoryMemento();
    const existing = bastion();
    const manager = new JumpServerConfigManager(globalState, new MemorySecretStore());
    await manager.saveBastion(existing, 'secret');

    expect(manager.getPreferredAccountKey(existing.id, 'asset-1')).toBeUndefined();
    await manager.setPreferredAccountKey(existing.id, 'asset-1', 'managed:acc-2');
    expect(manager.getPreferredAccountKey(existing.id, 'asset-1')).toBe('managed:acc-2');

    // Fresh instance reads from globalState
    const reloaded = new JumpServerConfigManager(globalState, new MemorySecretStore());
    expect(reloaded.getPreferredAccountKey(existing.id, 'asset-1')).toBe('managed:acc-2');

    await reloaded.deleteBastion(existing.id);
    expect(reloaded.getPreferredAccountKey(existing.id, 'asset-1')).toBeUndefined();
  });
});
