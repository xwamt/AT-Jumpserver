import { log } from '../utils/logger';
import {
  parseStoredWebSession,
  resolveJumpServerUrl,
  type JumpServerCookie
} from './cookieJar';
import {
  buildKokoConnectUrl,
  isKokoLoginRedirect,
  parseCsrfMiddlewareToken
} from './kokoEndpoints';
import type { JumpServerSettingsWithPassword } from './types';
import { buildOrigin } from './urls';

/**
 * Where the KoKo web-session cookies (sessionid + csrftoken) survive a window
 * reload. Injected rather than imported so the protocol modules never touch
 * the vscode API: the extension hands in a SecretStorage-backed implementation,
 * tests hand in an in-memory one.
 */
export interface JumpServerWebSessionStore {
  load(): Promise<string | undefined>;
  save(value: string): Promise<void>;
  clear(): Promise<void>;
}

/**
 * The slice of the client the Django web session needs. The cookie jar lives
 * on the client because every REST request also sends it; this module mutates
 * it through accessors instead of owning a second copy.
 */
export interface JumpServerWebSessionHost {
  readonly settings: JumpServerSettingsWithPassword;
  request(
    pathOrUrl: string,
    init?: RequestInit,
    requireOk?: boolean,
    budget?: 'request' | 'listing',
    allowedOrigins?: string[]
  ): Promise<Response>;
  getCookies(): JumpServerCookie[];
  setCookies(cookies: JumpServerCookie[]): void;
}

/**
 * Django form login, KoKo connect-page warmup and cookie persistence. Kept
 * separate from the REST transport and from the token/ticket logic so a
 * 5.0 cookie-less session never pays for the 4.x form-login machinery.
 */
export class JumpServerWebSession {
  private store: JumpServerWebSessionStore | undefined;
  private restorePromise: Promise<void> | undefined;
  private loginInflight: Promise<void> | undefined;
  private warmupInflight: Promise<void> | undefined;
  private lastWarmupMs = 0;

  constructor(private readonly host: JumpServerWebSessionHost) {}

  /**
   * Late store attachment, for a pooled client first built by a code path that
   * had no SecretStorage in reach (the asset refresh, for one). The first store
   * wins; a client never swaps stores mid-life.
   */
  attachStore(store: JumpServerWebSessionStore): void {
    if (this.store) {
      return;
    }
    this.store = store;
    this.restorePromise = this.restore().catch(() => undefined);
  }

  /** Resolves once any persisted session has been restored into the jar. */
  async ready(): Promise<void> {
    await this.restorePromise;
  }

  /** Resolves once an in-flight form login (if any) has settled. */
  async waitForPendingLogin(): Promise<void> {
    await this.loginInflight?.catch(() => undefined);
  }

  hasCookie(): boolean {
    return this.host.getCookies().some((cookie) => cookie.name === 'sessionid');
  }

  hasWebSession(): boolean {
    return this.hasCookie();
  }

  /** Django warmup share of the most recent openKoko*WebSocket call, in ms. */
  lastWarmupDurationMs(): number {
    return this.lastWarmupMs;
  }

  /** Each new WebSocket attempt must not inherit the previous warmup timing. */
  resetLastWarmup(): void {
    this.lastWarmupMs = 0;
  }

  async warmupKokoConnectPage(tokenId: string, timestamp = Date.now()): Promise<void> {
    if (this.warmupInflight) {
      await this.warmupInflight;
      const again = await this.tryWarmupKokoConnectPage(tokenId, timestamp);
      if (again) {
        return;
      }
    }
    this.warmupInflight = this.runWarmup(tokenId, timestamp).finally(() => {
      this.warmupInflight = undefined;
    });
    await this.warmupInflight;
  }

  /**
   * Makes sure the Django web session KoKo authenticates with exists, without
   * needing a connection token: the login form is posted with a tokenless
   * `next`. This is what lets a connect overlap the slowest cold step - the
   * form login - with the token and endpoint REST calls.
   */
  async ensureWebSession(): Promise<void> {
    await this.restorePromise;
    if (this.hasCookie()) {
      return;
    }
    this.loginInflight ??= this.runWebSessionLogin().finally(() => {
      this.loginInflight = undefined;
    });
    return this.loginInflight;
  }

  /** Drops the sessionid from jar and store: it is proven stale. */
  async invalidate(): Promise<void> {
    this.host.setCookies(this.host.getCookies().filter((cookie) => cookie.name !== 'sessionid'));
    await this.clearStored();
  }

  /**
   * A 5.0 bastion that accepted a ticket/Bearer handshake is cookie-less by
   * definition. Any sessionid left in the jar or SecretStorage is a 4.x
   * leftover that would otherwise cost one doomed cookie handshake per open.
   */
  async clearStaleAfterCookieLessHandshake(): Promise<void> {
    if (!this.hasCookie()) {
      return;
    }
    log.info('KoKo 5.0 cookie-less handshake succeeded; clearing stale web session cookies');
    await this.invalidate();
  }

  private async runWebSessionLogin(): Promise<void> {
    const started = Date.now();
    const authenticated = await this.loginWebForm('/core/auth/login/?next=/koko/connect/');
    if (!authenticated) {
      await this.clearStored();
      throw new Error('JumpServer web session login did not produce a session cookie.');
    }
    log.info(`KoKo web session login in ${Date.now() - started}ms`);
    await this.persist();
  }

  private async runWarmup(tokenId: string, timestamp: number): Promise<void> {
    const started = Date.now();
    try {
      const authenticated = await this.tryWarmupKokoConnectPage(tokenId, timestamp);
      if (authenticated) {
        log.info(`KoKo warmup ok in ${Date.now() - started}ms`);
        await this.persist();
        return;
      }
      await this.invalidate();
      const retried = await this.tryWarmupKokoConnectPage(tokenId, timestamp);
      if (!retried) {
        await this.clearStored();
        throw new Error('KoKo web session is not authenticated.');
      }
      log.info(`KoKo warmup login in ${Date.now() - started}ms`);
      await this.persist();
    } finally {
      this.lastWarmupMs = Date.now() - started;
    }
  }

  private async tryWarmupKokoConnectPage(tokenId: string, timestamp: number): Promise<boolean> {
    const connectUrl = buildKokoConnectUrl(this.host.settings.baseUrl, tokenId, timestamp);
    const initialConnectResponse = await this.host.request(connectUrl, {
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      },
      redirect: 'manual'
    }, false);
    if (initialConnectResponse.ok) {
      log.info('KoKo warmup skipped (already authenticated)');
      return true;
    }
    if (![301, 302, 303, 307, 308].includes(initialConnectResponse.status)) {
      throw new Error(`KoKo connect warmup failed with HTTP ${initialConnectResponse.status}.`);
    }

    const redirectLocation = initialConnectResponse.headers.get('location');
    if (!isKokoLoginRedirect(redirectLocation)) {
      return true;
    }
    if (await this.loginWebForm(redirectLocation || '/core/auth/login/?next=/koko/connect/')) {
      return true;
    }

    await this.host.request('/api/v1/users/profile/', { headers: { Accept: 'application/json' } }, false);
    const connectResponse = await this.host.request(connectUrl, {
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      },
      redirect: 'manual'
    }, false);
    if ([301, 302, 303, 307, 308].includes(connectResponse.status)) {
      return false;
    }
    if (!connectResponse.ok) {
      throw new Error(`KoKo connect warmup failed with HTTP ${connectResponse.status}.`);
    }
    return true;
  }

  /**
   * The Django form login that warmup and ensureWebSession share: GET the
   * login page for its csrf token, POST the credentials, then chase a few
   * redirect hops. Returns whether a sessionid is now in the jar.
   */
  private async loginWebForm(loginPath: string): Promise<boolean> {
    const loginPage = await this.host.request(loginPath, {
      headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
    }, false);
    const csrfToken = parseCsrfMiddlewareToken(await loginPage.text());

    const body = new URLSearchParams({
      csrfmiddlewaretoken: csrfToken,
      username: this.host.settings.username,
      password: this.host.settings.password,
      auto_login: 'on'
    });

    const loginSubmit = await this.host.request(loginPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Referer: resolveJumpServerUrl(this.host.settings.baseUrl, loginPath),
        Origin: buildOrigin(this.host.settings.baseUrl)
      },
      body: body.toString(),
      redirect: 'manual'
    }, false);

    // The login POST usually carries the sessionid cookie itself; once it is
    // in the jar the login is done, and following the post-login redirects is
    // a wasted round trip before the WebSocket handshake proves the session.
    if (this.hasCookie()) {
      return true;
    }
    let location = loginSubmit.headers.get('location');
    for (let index = 0; index < 5 && location; index += 1) {
      const redirectResponse = await this.host.request(location, { redirect: 'manual' }, false);
      // Some deployments only hand the session cookie out on a redirect hop.
      if (this.hasCookie()) {
        return true;
      }
      if (![301, 302, 303, 307, 308].includes(redirectResponse.status)) {
        break;
      }
      location = redirectResponse.headers.get('location');
    }
    return this.hasCookie();
  }

  private async clearStored(): Promise<void> {
    if (!this.store) {
      return;
    }
    try {
      await this.store.clear();
    } catch {
      // A failed clear only costs one doomed restore in the next window.
    }
  }

  private async persist(): Promise<void> {
    if (!this.store) {
      return;
    }
    // Only the two cookies the KoKo handshake needs go to disk. Never the
    // password, never the Bearer token, never unrelated cookies.
    const cookies = this.host.getCookies().filter(
      (cookie) => cookie.name === 'sessionid' || cookie.name === 'csrftoken'
    );
    if (!cookies.some((cookie) => cookie.name === 'sessionid')) {
      return;
    }
    try {
      await this.store.save(JSON.stringify({ cookies }));
    } catch {
      // Persistence is an optimization; the in-memory jar still works.
    }
  }

  private async restore(): Promise<void> {
    if (!this.store) {
      return;
    }
    const raw = await this.store.load();
    if (!raw) {
      return;
    }
    const restored = parseStoredWebSession(raw, this.host.settings.baseUrl);
    if (restored.length === 0) {
      return;
    }
    const cookies = this.host.getCookies();
    for (const cookie of restored) {
      const exists = cookies.some((candidate) =>
        candidate.name === cookie.name && candidate.domain === cookie.domain && candidate.path === cookie.path
      );
      if (!exists) {
        cookies.push(cookie);
      }
    }
    this.host.setCookies(cookies);
    // Cookie names only: the values are live session credentials.
    log.info(`KoKo web session restored (${restored.map((cookie) => cookie.name).join(', ')})`);
  }
}
