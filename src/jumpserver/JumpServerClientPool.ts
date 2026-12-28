import {
  JumpServerClient,
  type JumpServerCaptchaAnswer,
  type JumpServerCaptchaChallenge,
  type JumpServerWebSessionStore
} from './JumpServerClient';
import type { JumpServerSettingsWithPassword } from './types';
import { log } from '../utils/logger';

interface CachedClient {
  client: JumpServerClient;
  identity: string;
}

export interface JumpServerClientAcquireOptions {
  webSessionStore?: JumpServerWebSessionStore;
  bastionId?: string;
  kokoBearerHandshake?: boolean;
  promptMfaCode?: (challenge: Record<string, unknown>) => Promise<string | undefined>;
  promptCaptcha?: (challenge: JumpServerCaptchaChallenge) => Promise<JumpServerCaptchaAnswer | undefined>;
}

/**
 * One live client per bastion. The Bearer token and KoKo cookie jar live on
 * the client instance, so constructing a new one for every connect repeated
 * the full login. Org is not part of the identity: `setOrgId` is enough.
 */
export class JumpServerClientPool {
  private readonly entries = new Map<string, CachedClient>();

  constructor(
    private readonly factory: (
      settings: JumpServerSettingsWithPassword,
      options?: JumpServerClientAcquireOptions
    ) => JumpServerClient = (settings, options) =>
      new JumpServerClient(settings, undefined, {
        webSessionStore: options?.webSessionStore,
        bastionId: options?.bastionId,
        kokoBearerHandshake: options?.kokoBearerHandshake,
        promptMfaCode: options?.promptMfaCode,
        promptCaptcha: options?.promptCaptcha
      })
  ) {}

  acquire(
    bastionId: string,
    settings: JumpServerSettingsWithPassword,
    options?: JumpServerClientAcquireOptions
  ): JumpServerClient {
    const identity = clientCacheIdentity(settings, options);
    const cached = this.entries.get(bastionId);
    if (cached && cached.identity === identity) {
      cached.client.setOrgId(settings.orgId);
      if (typeof (cached.client as any).setBastionId === 'function' && !(cached.client as any).getBastionId?.()) {
        (cached.client as any).setBastionId(bastionId);
      }
      // A cached client may predate the store (the asset refresh path has no
      // SecretStorage in reach); the first caller that has one hands it over.
      if (options?.webSessionStore) {
        attachWebSessionStore(cached.client, options.webSessionStore);
      }
      log.info(`JumpServer client reused for bastion ${bastionId}`);
      return cached.client;
    }
    // A replaced client would otherwise keep its keep-alive sockets open.
    disposeClient(cached?.client);
    const client = this.factory(settings, options);
    if (typeof (client as any).setBastionId === 'function' && !(client as any).getBastionId?.()) {
      (client as any).setBastionId(bastionId);
    }
    this.entries.set(bastionId, { client, identity });
    log.info(`JumpServer client created for bastion ${bastionId}`);
    return client;
  }

  /** The live client for a bastion, if one exists. Never builds one. */
  peek(bastionId: string): JumpServerClient | undefined {
    return this.entries.get(bastionId)?.client;
  }

  drop(bastionId: string): void {
    disposeClient(this.entries.get(bastionId)?.client);
    this.entries.delete(bastionId);
  }

  dropAll(): void {
    for (const cached of this.entries.values()) {
      disposeClient(cached.client);
    }
    this.entries.clear();
  }
}

function disposeClient(client: JumpServerClient | undefined): void {
  // Guarded so test doubles without dispose() keep working.
  if (client && typeof (client as { dispose?: unknown }).dispose === 'function') {
    client.dispose();
  }
}

function attachWebSessionStore(client: JumpServerClient, store: JumpServerWebSessionStore): void {
  // Guarded so test doubles without attachWebSessionStore() keep working.
  if (typeof (client as { attachWebSessionStore?: unknown }).attachWebSessionStore === 'function') {
    client.attachWebSessionStore(store);
  }
}

function clientCacheIdentity(
  settings: JumpServerSettingsWithPassword,
  options?: JumpServerClientAcquireOptions
): string {
  return [
    settings.baseUrl,
    settings.username,
    settings.password,
    settings.verifyTls ? '1' : '0',
    settings.authMode ?? 'password',
    settings.accessKeyId ?? '',
    // The secret participates only as a cache discriminator; it never leaves
    // SecretStorage except as this in-memory settings object.
    settings.accessKeySecret ?? '',
    options?.kokoBearerHandshake ? '1' : '0'
  ].join('\0');
}
