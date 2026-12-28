import type { CachedJumpServerAsset, CachedJumpServerNode } from '../config/schema';
import { UserVisibleError } from '../utils/errors';
import { log } from '../utils/logger';
import { JumpServerApiError } from './apiError';
import {
  JumpServerAssetSync,
  type JumpServerAssetInventory
} from './JumpServerAssetSync';
import { JumpServerKokoTickets } from './JumpServerKokoTickets';
import { JumpServerRestClient } from './JumpServerRestClient';
import {
  JumpServerWebSession,
  type JumpServerCaptchaAnswer,
  type JumpServerCaptchaChallenge,
  type JumpServerWebSessionStore
} from './JumpServerWebSession';
export type { JumpServerCaptchaAnswer, JumpServerCaptchaChallenge };
import {
  extractAccessibleOrgsFromProfile,
  GLOBAL_ORG_ID,
  normalizeJumpServerOrgs,
  type JumpServerOrg
} from './orgs';
import { buildConnectionTokenPayload, currentOsParam } from './tokenPayload';
import type { FetchLike } from './restTransport';
import { buildOrigin } from './urls';
import { type ConnectMethod, normalizeConnectMethods } from './connectMethods';
import { detectKokoCapabilities } from './kokoCapability';
import { assetPathsFromNodes, type AssetPathMap } from './assetNormalizer';
import {
  buildKokoSftpWsUrl,
  buildKokoWsUrl,
  defaultWebSocketFactory,
  kokoWsAgentForEndpoint,
  type JumpServerTimeoutBudget,
  type JumpServerTimeouts,
  type KokoWebSocket,
  type WebSocketFactory
} from './kokoEndpoints';
import type {
  JumpServerAccountRef,
  JumpServerConnectionProtocol,
  JumpServerEndpoint,
  JumpServerSettingsWithPassword
} from './types';

export * from './JumpServerPublicApi';

export const ASSET_DETAIL_CACHE_LIMIT = 64;

/**
 * How long a cached asset detail may be reused. Permissions are edited on the
 * JumpServer side while this window lives in the IDE, so an unbounded cache
 * would make newly granted accounts invisible until the window restarted.
 */
export const ASSET_DETAIL_TTL_MS = 5 * 60_000;

export { classifyRestFailure, JumpServerApiError } from './apiError';
export { JUMPSERVER_CLIENT_USER_AGENT } from './restTransport';
export { buildOrigin } from './urls';

export class JumpServerClient {
  private assetDetails = new Map<string, { detail: Record<string, any>; cachedAt: number }>();
  private detailInflight = new Map<string, Promise<Record<string, any>>>();
  /**
   * `false` once JumpServer rejects a `PATCH .../reuse/` with a status that
   * means the deployment does not support reusable Tokens. `undefined` means
   * "not probed yet", so the first attempt still goes out.
   */
  private tokenReuseSupported: boolean | undefined;
  private smartEndpoint: JumpServerEndpoint | undefined;
  private connectMethodsCache: { methods: Record<string, ConnectMethod[]>; expiresAt: number } | undefined;
  private connectMethodsInflight: Promise<Record<string, ConnectMethod[]>> | undefined;
  private orgId: string;
  private readonly rest: JumpServerRestClient;
  private readonly assetSync: JumpServerAssetSync;
  private readonly webSession: JumpServerWebSession;
  private readonly kokoBearerHandshake: boolean;
  private readonly kokoTickets: JumpServerKokoTickets;
  private bastionId?: string;

  constructor(
    private readonly settings: JumpServerSettingsWithPassword,
    fetchImpl?: FetchLike,
    options: Partial<JumpServerTimeouts> & {
      sleep?: (ms: number) => Promise<void>;
      webSessionStore?: JumpServerWebSessionStore;
      kokoBearerHandshake?: boolean;
      bastionId?: string;
      /** Password-mode MFA challenge handler; receives the server response body. */
      promptMfaCode?: (challenge: Record<string, unknown>) => Promise<string | undefined>;
      /** Interactive login captcha handler for JumpServer deployments that require captcha. */
      promptCaptcha?: (challenge: JumpServerCaptchaChallenge) => Promise<JumpServerCaptchaAnswer | undefined>;
    } = {}
  ) {
    const { webSessionStore, kokoBearerHandshake, bastionId, promptCaptcha, ...restOptions } = options;
    this.orgId = settings.orgId;
    this.kokoBearerHandshake = Boolean(kokoBearerHandshake);
    this.bastionId = bastionId;
    this.rest = new JumpServerRestClient(settings, fetchImpl, {
      ...restOptions,
      getOrgId: () => this.orgId,
      onAuthReset: () => {
        this.assetDetails.clear();
        this.detailInflight.clear();
        this.smartEndpoint = undefined;
      }
    });
    this.kokoTickets = new JumpServerKokoTickets({
      settings,
      getOrgId: () => this.orgId,
      request: (pathOrUrl, init, requireOk, budget, allowedOrigins) =>
        this.rest.request(pathOrUrl, init, requireOk, budget, allowedOrigins),
      ensureAuthToken: () => this.ensureAuthToken(),
      isAccessKeyAuth: () => this.rest.isAccessKeyAuth(),
      getAuthToken: () => this.rest.getAuthToken(),
      resetAuth: () => this.rest.resetAuth()
    });
    this.assetSync = new JumpServerAssetSync({
      baseUrl: settings.baseUrl,
      ensureAuthToken: () => this.ensureAuthToken(),
      authenticatedRequest: (pathOrUrl, init, budget) => this.rest.authenticatedRequest(pathOrUrl, init, budget),
      sleep: (ms) => this.rest.sleepFor(ms)
    });
    this.webSession = new JumpServerWebSession({
      settings,
      request: (pathOrUrl, init, requireOk, budget, allowedOrigins) =>
        this.rest.request(pathOrUrl, init, requireOk, budget, allowedOrigins),
      getCookies: () => this.rest.getCookies(),
      setCookies: (cookies) => this.rest.setCookies(cookies),
      promptMfaCode: restOptions.promptMfaCode,
      promptCaptcha
    });
    if (webSessionStore) {
      this.attachWebSessionStore(webSessionStore);
    }
  }

  getBastionId(): string | undefined {
    return this.bastionId;
  }

  setBastionId(bastionId: string): void {
    this.bastionId = bastionId;
  }

  /**
   * Late store attachment, for a pooled client first built by a code path
   * that had no SecretStorage in reach (the asset refresh, for one). The
   * first store wins; a client never swaps stores mid-life.
   */
  attachWebSessionStore(store: JumpServerWebSessionStore): void {
    this.webSession.attachStore(store);
  }

  setOrgId(orgId: string): void {
    this.orgId = orgId;
    this.connectMethodsCache = undefined;
    this.kokoTickets.clear();
    // Asset permissions are organization-scoped; a detail cached under the
    // previous org must never answer for the new one.
    this.clearAssetDetails();
    // A different org may expose a different connection-token behavior.
    this.tokenReuseSupported = undefined;
  }

  clearAssetDetails(): void {
    this.assetDetails.clear();
    this.detailInflight.clear();
  }

  invalidateTicket(tokenId: string, kind: 'terminal' | 'sftp'): void {
    this.kokoTickets.invalidate(tokenId, kind);
  }

  async createKokoConnectTicket(input: {
    endpoint: JumpServerEndpoint;
    tokenId: string;
    orgId?: string;
  }): Promise<{ ticket: string; tokenId: string; expiresIn: number }> {
    return this.kokoTickets.create(input);
  }

  async getOrCreateKokoConnectTicket(
    endpoint: JumpServerEndpoint,
    tokenId: string,
    kind: 'terminal' | 'sftp'
  ): Promise<string> {
    return this.kokoTickets.getOrCreate(endpoint, tokenId, kind);
  }

  getBaseUrl(): string {
    return this.settings.baseUrl;
  }

  async getClientVersions(): Promise<string[]> {
    // Goes through the authenticated path so an expired Bearer is refreshed
    // instead of degrading 5.0 capability detection to a slow Cookie login.
    const response = await this.authenticatedRequest('/api/v1/settings/client/versions/', { method: 'GET' });
    const data = await response.json();
    if (Array.isArray(data)) {
      return data.map(String);
    }
    if (data && typeof data === 'object' && Array.isArray((data as any).data)) {
      return (data as any).data.map(String);
    }
    return [];
  }

  dispose(): void {
    this.rest.dispose();
  }

  ensureAuthToken(): Promise<string> {
    return this.rest.ensureAuthToken();
  }

  private isAccessKeyAuth(): boolean {
    return this.rest.isAccessKeyAuth();
  }

  async listAssets(input: { limit: number; offset: number; treePaths?: AssetPathMap }): Promise<CachedJumpServerAsset[]> {
    return this.assetSync.listAssets(input);
  }

  async listAllAssets(input: {
    pageSize?: number;
    maxAssets?: number;
    concurrency?: number;
    treePaths?: AssetPathMap;
  } = {}): Promise<JumpServerAssetInventory> {
    return this.assetSync.listAllAssets(input);
  }

  async listAssetTreePaths(): Promise<AssetPathMap> {
    return assetPathsFromNodes(await this.assetSync.listAssetNodes());
  }

  async listAssetNodes(): Promise<CachedJumpServerNode[]> {
    return this.assetSync.listAssetNodes();
  }

  /** Cheapest call that proves the credentials and the org header work. */
  async getUserProfile(): Promise<Record<string, unknown>> {
    await this.ensureAuthToken();
    const response = await this.authenticatedRequest('/api/v1/users/profile/');
    return await response.json() as Record<string, unknown>;
  }

  async healthCheck(): Promise<Record<string, unknown>> {
    const response = await this.request('/api/health/', { headers: { Accept: 'application/json' } }, false);
    if (response.status === 404) {
      return { skipped: true };
    }
    if (!response.ok) {
      await this.rest.requireOkResponse(response, '/api/health/');
    }
    const raw = await response.text();
    if (!raw) {
      return {};
    }
    try {
      const payload = JSON.parse(raw) as unknown;
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        return payload as Record<string, unknown>;
      }
      return {};
    } catch {
      return {};
    }
  }

  async listAccessibleOrgs(): Promise<JumpServerOrg[]> {
    const previousOrgId = this.orgId;
    try {
      this.setOrgId(GLOBAL_ORG_ID);
      let records: unknown[];
      try {
        records = await this.getPaginated('/api/v1/orgs/orgs/');
      } catch (error) {
        if (!(error instanceof JumpServerApiError) || error.reason !== 'forbidden') {
          throw error;
        }
        this.setOrgId('');
        try {
          records = await this.getPaginated('/api/v1/orgs/orgs/');
        } catch (retryError) {
          if (!(retryError instanceof JumpServerApiError) || retryError.reason !== 'forbidden') {
            throw retryError;
          }
          // Non-admin JumpServer users (e.g. OrgUser on v4.4.0) lack orgs.view_org
          // and receive 403 from /api/v1/orgs/orgs/. Fall back to their own profile's
          // org lists or current org endpoint.
          const profile = await this.getUserProfile();
          const profileOrgs = extractAccessibleOrgsFromProfile(profile);
          if (profileOrgs.length > 0) {
            return profileOrgs;
          }
          return [await this.getCurrentOrg()];
        }
      }
      return normalizeJumpServerOrgs(records);
    } finally {
      this.setOrgId(previousOrgId);
    }
  }

  async getCurrentOrg(): Promise<JumpServerOrg> {
    const response = await this.authenticatedRequest('/api/v1/orgs/orgs/current/');
    const body = await response.json() as { id?: unknown; name?: unknown };
    if (!body.id) {
      throw new Error('JumpServer current org response did not include id.');
    }
    return { id: String(body.id), name: String(body.name || body.id) };
  }

  async getAssetDetail(assetId: string): Promise<Record<string, any>> {
    const cached = this.assetDetails.get(assetId);
    if (cached && Date.now() - cached.cachedAt <= ASSET_DETAIL_TTL_MS) {
      log.info(`asset detail reused for ${assetId}`);
      return cached.detail;
    }
    if (cached) {
      this.assetDetails.delete(assetId);
    }
    // Prefetch and connect race for the same asset; the second caller must
    // join the first fetch instead of firing its own.
    const inflight = this.detailInflight.get(assetId);
    if (inflight) {
      log.info(`asset detail fetch joined for ${assetId}`);
      return inflight;
    }
    const fetching = this.fetchAssetDetail(assetId);
    this.detailInflight.set(assetId, fetching);
    try {
      const detail = await fetching;
      this.cacheAssetDetail(assetId, detail);
      return detail;
    } finally {
      // A rejection is never cached: dropping the in-flight entry either way
      // lets the next caller retry.
      this.detailInflight.delete(assetId);
    }
  }

  private async fetchAssetDetail(assetId: string): Promise<Record<string, any>> {
    await this.ensureAuthToken();
    const response = await this.authenticatedRequest(`/api/v1/perms/users/self/assets/${encodeURIComponent(assetId)}/`);
    return await response.json() as Record<string, any>;
  }

  private cacheAssetDetail(assetId: string, detail: Record<string, any>): void {
    // Re-inserting moves the id to the back, so the Map's iteration order is
    // least-recently-stored first and the first key is the eviction pick.
    this.assetDetails.delete(assetId);
    this.assetDetails.set(assetId, { detail, cachedAt: Date.now() });
    while (this.assetDetails.size > ASSET_DETAIL_CACHE_LIMIT) {
      const oldest = this.assetDetails.keys().next().value as string | undefined;
      if (oldest === undefined) {
        break;
      }
      this.assetDetails.delete(oldest);
    }
  }

  async getConnectMethods(): Promise<Record<string, ConnectMethod[]>> {
    const now = Date.now();
    if (this.connectMethodsCache && this.connectMethodsCache.expiresAt > now) {
      return this.connectMethodsCache.methods;
    }
    if (this.connectMethodsInflight) {
      return this.connectMethodsInflight;
    }
    this.connectMethodsInflight = (async () => {
      await this.ensureAuthToken();
      const os = currentOsParam();
      const response = await this.authenticatedRequest(
        `/api/v1/terminal/components/connect-methods/?os=${os}`
      );
      const json = await response.json();
      const methods = normalizeConnectMethods(json);
      this.connectMethodsCache = {
        methods,
        expiresAt: Date.now() + 30_000
      };
      return methods;
    })().finally(() => {
      this.connectMethodsInflight = undefined;
    });
    return this.connectMethodsInflight;
  }

  canReuseConnectionToken(): boolean {
    return this.tokenReuseSupported !== false;
  }

  async markTokenReusable(tokenId: string): Promise<boolean> {
    if (this.tokenReuseSupported === false) {
      return false;
    }
    try {
      await this.ensureAuthToken();
      const response = await this.authenticatedRequest(
        `/api/v1/authentication/connection-token/${encodeURIComponent(tokenId)}/reuse/`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ is_reusable: true })
        }
      );
      return response.ok;
    } catch (error) {
      if (
        error instanceof JumpServerApiError &&
        error.statusCode !== undefined &&
        [400, 403, 404, 405].includes(error.statusCode)
      ) {
        // The deployment does not implement token reuse. Remember it so a
        // default-off bastion does not receive a doomed PATCH per connect.
        this.tokenReuseSupported = false;
      }
      log.debug(`markTokenReusable failed: ${String(error)}`);
      return false;
    }
  }

  async createConnectionToken(input: {
    assetId: string;
    account: JumpServerAccountRef;
    protocol: JumpServerConnectionProtocol;
    connectMethod?: string;
  }): Promise<{ id: string; personalCredentialId?: string }> {
    await this.ensureAuthToken();
    const postToken = (payload: Record<string, unknown>) =>
      this.authenticatedRequest('/api/v1/authentication/connection-token/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
    let response: Response;
    try {
      response = await postToken(buildConnectionTokenPayload(input));
    } catch (error) {
      const code = error instanceof JumpServerApiError && error.details && typeof error.details === 'object'
        ? (error.details as { code?: unknown }).code
        : undefined;
      if (
        error instanceof JumpServerApiError &&
        error.statusCode === 400 &&
        code === 'perm_account_invalid' &&
        input.account.kind !== 'alias' &&
        input.account.alias &&
        input.account.id &&
        input.account.alias !== input.account.id
      ) {
        response = await postToken(buildConnectionTokenPayload({
          ...input,
          account: { ...input.account, alias: undefined }
        }));
      } else {
        throw error;
      }
    }
    const body = await response.json() as { id?: unknown; personal_credential_id?: unknown };
    if (!body.id) {
      throw new Error(input.protocol === 'mysql'
        ? 'JumpServer MySQL connection-token response did not include id.'
        : 'JumpServer connection-token response did not include id.');
    }
    return {
      id: String(body.id),
      personalCredentialId: body.personal_credential_id ? String(body.personal_credential_id) : undefined
    };
  }

  async getSmartEndpoint(tokenId: string): Promise<JumpServerEndpoint> {
    if (this.smartEndpoint) {
      log.info('KoKo endpoint reused');
      return this.smartEndpoint;
    }
    await this.ensureAuthToken();
    const response = await this.authenticatedRequest(
      `/api/v1/terminal/endpoints/smart/?protocol=https&token=${encodeURIComponent(tokenId)}`
    );
    this.smartEndpoint = await response.json() as JumpServerEndpoint;
    return this.smartEndpoint;
  }

  /**
   * Same lookup keyed by asset id instead of a connection token, which lets a
   * connect resolve the endpoint while the token POST is still in flight. The
   * two lookups share the per-client cache: the smart endpoint is a property
   * of the deployment, not of the credential used to ask for it.
   */
  async getSmartEndpointForAsset(assetId: string): Promise<JumpServerEndpoint> {
    if (this.smartEndpoint) {
      log.info('KoKo endpoint reused');
      return this.smartEndpoint;
    }
    await this.ensureAuthToken();
    const response = await this.authenticatedRequest(
      `/api/v1/terminal/endpoints/smart/?protocol=https&asset_id=${encodeURIComponent(assetId)}`
    );
    this.smartEndpoint = await response.json() as JumpServerEndpoint;
    return this.smartEndpoint;
  }

  async warmupKokoConnectPage(tokenId: string, timestamp = Date.now()): Promise<void> {
    await this.webSession.warmupKokoConnectPage(tokenId, timestamp);
  }

  hasWebSession(): boolean {
    return this.webSession.hasWebSession();
  }

  /** Django warmup share of the most recent openKoko*WebSocket call, in ms. */
  lastKokoWarmupMs(): number {
    return this.webSession.lastWarmupDurationMs();
  }

  /**
   * Makes sure the Django web session KoKo authenticates with exists, without
   * needing a connection token: the login form is posted with a tokenless
   * `next`. This is what lets a connect overlap the slowest cold step - the
   * form login - with the token and endpoint REST calls.
   */
  async ensureWebSession(options?: { interactive?: boolean }): Promise<void> {
    await this.webSession.ensureWebSession(options);
  }

  async openKokoWebSocket(input: {
    endpoint: JumpServerEndpoint;
    tokenId: string;
    cols: number;
    rows: number;
    webSocketFactory?: WebSocketFactory;
  }): Promise<KokoWebSocket> {
    return this.openKokoSocket({
      kind: 'terminal',
      ...input
    });
  }

  async openKokoSftpWebSocket(input: {
    endpoint: JumpServerEndpoint;
    tokenId: string;
    timestamp?: number;
    webSocketFactory?: WebSocketFactory;
  }): Promise<KokoWebSocket> {
    return this.openKokoSocket({
      kind: 'sftp',
      ...input
    });
  }

  private async openKokoSocket(input: {
    kind: 'terminal' | 'sftp';
    endpoint: JumpServerEndpoint;
    tokenId: string;
    cols?: number;
    rows?: number;
    timestamp?: number;
    webSocketFactory?: WebSocketFactory;
  }): Promise<KokoWebSocket> {
    this.webSession.resetLastWarmup();
    // A restored or in-flight web session is about to make the cookie-first
    // handshake below possible; starting a second form login instead would
    // waste the one already running.
    await this.webSession.ready();
    await this.webSession.waitForPendingLogin();

    const open = (options?: { ticket?: string; bearerToken?: string; useCookie?: boolean }) => {
      const url = input.kind === 'sftp'
        ? buildKokoSftpWsUrl(this.settings.baseUrl, input.endpoint, input.tokenId, input.timestamp, options?.ticket)
        : buildKokoWsUrl(this.settings.baseUrl, input.endpoint, input.tokenId, undefined, options?.ticket);
      const factory = input.webSocketFactory ?? this.timedWebSocketFactory();
      const headers: Record<string, string> = {
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'User-Agent': input.kind === 'sftp' ? 'AT JumpServer SFTP' : 'AT JumpServer Terminal'
      };
      if (options?.useCookie) {
        headers.Cookie = this.cookieHeader();
      }
      if (options?.bearerToken) {
        headers.Authorization = `Bearer ${options.bearerToken}`;
      }
      return factory(url, {
        origin: buildOrigin(this.settings.baseUrl),
        headers,
        rejectUnauthorized: this.settings.verifyTls,
        // Same-authority handshakes resume the REST agent's warm TLS session.
        agent: kokoWsAgentForEndpoint(this.settings.baseUrl, input.endpoint, this.rest.getAgent())
      });
    };

    if (this.webSession.hasCookie()) {
      try {
        log.info(`KoKo ${input.kind} websocket with cached session`);
        return await open({ useCookie: true });
      } catch {
        log.info(`KoKo ${input.kind} websocket handshake failed; probing capability / warming up`);
      }
    }

    const caps = await detectKokoCapabilities(this, this.bastionId);

    if (!caps.cookieLess && this.isAccessKeyAuth()) {
      // Access Key mode is an HTTP Signature contract; the legacy Django form
      // fallback would post an empty password and fail in a confusing way.
      throw new UserVisibleError(
        'Access Key authentication requires JumpServer 5.0 or newer. Use password authentication for 3.x/4.x bastions.'
      );
    }

    if (caps.cookieLess) {
      if (this.kokoBearerHandshake && !this.isAccessKeyAuth()) {
        try {
          const bearer = await this.ensureAuthToken();
          const socket = await open({ bearerToken: bearer });
          await this.webSession.clearStaleAfterCookieLessHandshake();
          return socket;
        } catch (error: any) {
          log.warn(`KoKo WS Bearer handshake failed (${error?.message ?? String(error)}); retrying without Bearer`);
        }
      }

      try {
        const ticket = await this.getOrCreateKokoConnectTicket(input.endpoint, input.tokenId, input.kind);
        try {
          const socket = await open({ ticket });
          await this.webSession.clearStaleAfterCookieLessHandshake();
          return socket;
        } catch (wsError: any) {
          const is401 = wsError instanceof Error && /401/.test(wsError.message);
          if (is401) {
            log.info(`KoKo ticket WS handshake returned 401; refreshing ticket`);
            this.invalidateTicket(input.tokenId, input.kind);
            const freshTicket = await this.getOrCreateKokoConnectTicket(input.endpoint, input.tokenId, input.kind);
            const socket = await open({ ticket: freshTicket });
            await this.webSession.clearStaleAfterCookieLessHandshake();
            return socket;
          }
          throw wsError;
        }
      } catch (ticketError: any) {
        log.warn(`KoKo ticket handshake failed (${ticketError?.message ?? String(ticketError)}); falling back to cookie authentication`);
      }
    }

    await this.webSession.warmupKokoConnectPage(input.tokenId);
    return open({ useCookie: true });
  }

  private timedWebSocketFactory(): WebSocketFactory {
    return (url, options) => defaultWebSocketFactory(url, options, this.rest.getWebSocketTimeoutMs());
  }

  private getPaginated(path: string): Promise<unknown[]> {
    return this.assetSync.getPaginated(path);
  }

  private authenticatedRequest(
    pathOrUrl: string,
    init: RequestInit = {},
    budget: JumpServerTimeoutBudget = 'request'
  ): Promise<Response> {
    return this.rest.authenticatedRequest(pathOrUrl, init, budget);
  }

  private request(
    pathOrUrl: string,
    init: RequestInit = {},
    requireOk = true,
    budget: JumpServerTimeoutBudget = 'request',
    allowedOrigins: string[] = []
  ): Promise<Response> {
    return this.rest.request(pathOrUrl, init, requireOk, budget, allowedOrigins);
  }

  cookieHeader(): string {
    return this.rest.cookieHeader();
  }
}
