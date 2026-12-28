import { UserVisibleError } from '../utils/errors';
import { log } from '../utils/logger';
import {
  isPersistedWebSessionCookieName,
  isPublicKeyCookieName,
  isSessionCookieName,
  parseStoredWebSession,
  resolveJumpServerUrl,
  type JumpServerCookie
} from './cookieJar';
import {
  buildKokoConnectUrl,
  isKokoLoginRedirect,
  logRoute,
  parseCsrfMiddlewareToken
} from './kokoEndpoints';
import { encryptJumpServerPassword } from './passwordCrypto';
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

export interface JumpServerCaptchaChallenge {
  imageDataUrl: string;
  key: string;
  refresh?: () => Promise<{ imageDataUrl: string; key: string }>;
}

export interface JumpServerCaptchaAnswer {
  key: string;
  code: string;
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
  promptMfaCode?: (challenge: Record<string, unknown>) => Promise<string | undefined>;
  promptCaptcha?: (challenge: JumpServerCaptchaChallenge) => Promise<JumpServerCaptchaAnswer | undefined>;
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
    return this.host.getCookies().some((cookie) => isSessionCookieName(cookie.name));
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
  async ensureWebSession(options?: { interactive?: boolean }): Promise<void> {
    await this.restorePromise;
    if (this.hasCookie()) {
      return;
    }
    const interactive = options?.interactive ?? false;
    this.loginInflight ??= this.runWebSessionLogin(interactive).finally(() => {
      this.loginInflight = undefined;
    });
    return this.loginInflight;
  }

  /** Drops session cookies from jar and store: they are proven stale. */
  async invalidate(): Promise<void> {
    this.host.setCookies(this.host.getCookies().filter((cookie) => !isSessionCookieName(cookie.name)));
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

  private async runWebSessionLogin(interactive = false): Promise<void> {
    const started = Date.now();
    const authenticated = await this.loginWebForm('/core/auth/login/?next=/koko/connect/', interactive);
    if (!authenticated) {
      await this.invalidate();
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
    if (await this.loginWebForm(redirectLocation || '/core/auth/login/?next=/koko/connect/', true)) {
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
  private async loginWebForm(loginPath: string, interactive = true): Promise<boolean> {
    const loginPage = await this.host.request(loginPath, {
      headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
    }, false);
    const loginHtml = await loginPage.text();
    const csrfToken = parseCsrfMiddlewareToken(loginHtml);
    const captcha = parseLoginCaptcha(loginHtml);

    let captchaAnswer: JumpServerCaptchaAnswer | undefined;
    if (captcha) {
      if (!interactive) {
        await this.invalidate();
        return false;
      }
      if (!this.host.promptCaptcha) {
        await this.invalidate();
        throw new UserVisibleError('Login captcha verification is required.');
      }
      const imageDataUrl = await this.fetchCaptchaImageDataUrl(captcha.imageUrl);
      const refresh = async (): Promise<{ imageDataUrl: string; key: string }> => {
        const refreshResp = await this.host.request('/core/auth/captcha/refresh/', {
          headers: {
            Accept: 'application/json',
            'X-Requested-With': 'XMLHttpRequest'
          }
        }, false);
        if (!refreshResp.ok) {
          throw new UserVisibleError('Failed to refresh JumpServer login captcha.');
        }
        const payload = await refreshResp.json() as { key?: unknown; image_url?: unknown };
        const nextKey = typeof payload?.key === 'string' ? payload.key.trim() : '';
        if (!nextKey) {
          throw new UserVisibleError('Failed to refresh JumpServer login captcha.');
        }
        const nextImageUrl = typeof payload?.image_url === 'string' && payload.image_url.trim()
          ? payload.image_url.trim()
          : `/core/auth/captcha/image/${encodeURIComponent(nextKey)}/`;
        return {
          key: nextKey,
          imageDataUrl: await this.fetchCaptchaImageDataUrl(nextImageUrl)
        };
      };
      const answer = await this.host.promptCaptcha({ imageDataUrl, key: captcha.key, refresh });
      if (!answer || !answer.code.trim()) {
        await this.invalidate();
        throw new UserVisibleError('Login captcha verification was cancelled.');
      }
      captchaAnswer = { key: answer.key, code: answer.code.trim() };
    }

    const body = new URLSearchParams({
      csrfmiddlewaretoken: csrfToken,
      username: this.host.settings.username,
      password: this.host.settings.password,
      auto_login: 'on'
    });
    if (captchaAnswer) {
      body.set('captcha_0', captchaAnswer.key);
      body.set('captcha_1', captchaAnswer.code);
    }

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

    let finalSubmit = loginSubmit;
    let retriedEncrypted = false;
    if (![301, 302, 303, 307, 308].includes(finalSubmit.status)) {
      const pubKeyCookie = this.host.getCookies().find((cookie) => isPublicKeyCookieName(cookie.name));
      if (pubKeyCookie?.value && !captchaAnswer) {
        const retryHtml = await finalSubmit.text();
        if (!parseLoginCaptcha(retryHtml)) {
          let encryptedPassword: string | undefined;
          try {
            encryptedPassword = encryptJumpServerPassword(this.host.settings.password, pubKeyCookie.value);
          } catch (error) {
            log.warn(`JumpServer public key password encryption failed: ${error instanceof Error ? error.message : String(error)}`);
          }
          if (encryptedPassword) {
            const nextCsrf = tryParseCsrfMiddlewareToken(retryHtml) ?? csrfToken;
            const encryptedBody = new URLSearchParams({
              csrfmiddlewaretoken: nextCsrf,
              username: this.host.settings.username,
              password: encryptedPassword,
              auto_login: 'on'
            });
            retriedEncrypted = true;
            finalSubmit = await this.host.request(loginPath, {
              method: 'POST',
              headers: {
                'content-type': 'application/x-www-form-urlencoded',
                Referer: resolveJumpServerUrl(this.host.settings.baseUrl, loginPath),
                Origin: buildOrigin(this.host.settings.baseUrl)
              },
              body: encryptedBody.toString(),
              redirect: 'manual'
            }, false);
          }
        }
      }
    }

    // JumpServer v4.4.0 sets a pre-login `jms_sessionid` on GET /core/auth/login/,
    // so a 200 (stayed on login page) or a redirect to `/core/auth/login/*` is
    // NOT proof of an authenticated session.
    if (![301, 302, 303, 307, 308].includes(finalSubmit.status)) {
      log.warn(`KoKo web login POST returned HTTP ${finalSubmit.status} (encryptedRetry=${retriedEncrypted}, captcha=${Boolean(captchaAnswer)})`);
      await this.invalidate();
      if (captchaAnswer) {
        throw new UserVisibleError('Login captcha or password was rejected. Check the code and try again.');
      }
      return false;
    }
    let location = finalSubmit.headers.get('location');
    if (!location) {
      log.warn(`KoKo web login POST returned HTTP ${finalSubmit.status} with no Location header`);
      await this.invalidate();
      return false;
    }
    if (!isKokoLoginRedirect(location) && this.hasCookie()) {
      return true;
    }

    let mfaSubmitted = false;
    let hops = 0;
    let lastStatus = finalSubmit.status;
    let lastRoute = logRoute(resolveJumpServerUrl(this.host.settings.baseUrl, location));
    for (let index = 0; index < 8 && location; index += 1) {
      const currentUrl = location;
      hops = index + 1;
      lastRoute = logRoute(resolveJumpServerUrl(this.host.settings.baseUrl, currentUrl));
      const hopResponse = await this.host.request(currentUrl, {
        headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
        redirect: 'manual'
      }, false);
      lastStatus = hopResponse.status;
      if ([301, 302, 303, 307, 308].includes(hopResponse.status)) {
        const nextLocation = hopResponse.headers.get('location');
        if (nextLocation && !isKokoLoginRedirect(nextLocation) && this.hasCookie()) {
          return true;
        }
        location = nextLocation;
        continue;
      }
      if (hopResponse.status === 200) {
        const html = await hopResponse.text();
        if (isWebMfaPage(currentUrl, html)) {
          if (!interactive) {
            await this.invalidate();
            return false;
          }
          if (mfaSubmitted) {
            await this.invalidate();
            throw new UserVisibleError('Multi-factor authentication was rejected. Check the code and try again.');
          }
          const mfaCsrf = parseCsrfMiddlewareToken(html);
          const choices = parseWebMfaChoices(html);
          const mfaType = choices.includes('otp') ? 'otp' : (choices[0] || 'otp');
          const code = await this.host.promptMfaCode?.({
            source: 'web',
            choices,
            mfaType,
            url: currentUrl
          });
          if (!code) {
            await this.invalidate();
            throw new UserVisibleError('Multi-factor authentication is required, but no code was provided.');
          }
          const mfaBody = new URLSearchParams({
            csrfmiddlewaretoken: mfaCsrf,
            mfa_type: mfaType,
            code
          });
          const mfaSubmit = await this.host.request(currentUrl, {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              Referer: resolveJumpServerUrl(this.host.settings.baseUrl, currentUrl),
              Origin: buildOrigin(this.host.settings.baseUrl)
            },
            body: mfaBody.toString(),
            redirect: 'manual'
          }, false);
          mfaSubmitted = true;
          lastStatus = mfaSubmit.status;
          if (![301, 302, 303, 307, 308].includes(mfaSubmit.status)) {
            await this.invalidate();
            throw new UserVisibleError('Multi-factor authentication was rejected. Check the code and try again.');
          }
          const afterMfa = mfaSubmit.headers.get('location');
          if (!afterMfa) {
            await this.invalidate();
            return false;
          }
          if (!isKokoLoginRedirect(afterMfa) && this.hasCookie()) {
            return true;
          }
          location = afterMfa;
          continue;
        }
        if (!isKokoLoginRedirect(currentUrl) && this.hasCookie()) {
          return true;
        }
        break;
      }
      break;
    }
    log.warn(`KoKo web login did not complete (hops=${hops}, lastStatus=${lastStatus}, lastRoute=${lastRoute}, hasCookie=${this.hasCookie()})`);
    await this.invalidate();
    return false;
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
    // Only the cookies the KoKo handshake needs go to disk. Never the
    // password, never the Bearer token, never unrelated cookies.
    const cookies = this.host.getCookies().filter(
      (cookie) => isPersistedWebSessionCookieName(cookie.name)
    );
    if (!cookies.some((cookie) => isSessionCookieName(cookie.name))) {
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

  private async fetchCaptchaImageDataUrl(imageUrl: string): Promise<string> {
    const response = await this.host.request(imageUrl, {
      headers: { Accept: 'image/*,*/*;q=0.8' }
    }, false);
    if (!response.ok) {
      throw new UserVisibleError('Failed to load JumpServer login captcha image.');
    }
    const rawType = response.headers.get('content-type') ?? '';
    const mime = rawType.split(';')[0]?.trim() || 'image/png';
    const base64 = Buffer.from(await response.arrayBuffer()).toString('base64');
    return `data:${mime};base64,${base64}`;
  }
}

function tryParseCsrfMiddlewareToken(html: string): string | undefined {
  try {
    return parseCsrfMiddlewareToken(html);
  } catch {
    return undefined;
  }
}

function parseLoginCaptcha(html: string): { key: string; imageUrl: string } | undefined {
  let key: string | undefined;
  for (const inputMatch of html.matchAll(/<input\b[^>]*>/gi)) {
    const tag = inputMatch[0];
    if (!/\bname=["']captcha_0["']/i.test(tag)) {
      continue;
    }
    const valueMatch = tag.match(/\bvalue=["']([^"']+)["']/i);
    if (valueMatch?.[1]) {
      key = valueMatch[1].trim();
      break;
    }
  }
  if (!key) {
    return undefined;
  }
  let imageUrl = `/core/auth/captcha/image/${encodeURIComponent(key)}/`;
  for (const imgMatch of html.matchAll(/<img\b[^>]*>/gi)) {
    const srcMatch = imgMatch[0].match(/\bsrc=["']([^"']*captcha[^"']*)["']/i);
    if (srcMatch?.[1]) {
      imageUrl = srcMatch[1].trim();
      break;
    }
  }
  return { key, imageUrl };
}

function isWebMfaPage(url: string, html: string): boolean {
  return /\/(?:core\/)?auth\/login\/(?:mfa|otp)(?:\/|\?|$)/i.test(url) ||
    /<select[^>]*name=["']mfa_type["']/i.test(html);
}

function parseWebMfaChoices(html: string): string[] {
  const selectMatch = html.match(/<select[^>]*name=["']mfa_type["'][^>]*>([\s\S]*?)<\/select>/i);
  if (!selectMatch) {
    return ['otp'];
  }
  const choices: string[] = [];
  for (const optionMatch of selectMatch[1].matchAll(/<option([^>]*)>/gi)) {
    const attrs = optionMatch[1];
    if (/\bdisabled\b/i.test(attrs)) {
      continue;
    }
    const valueMatch = attrs.match(/\bvalue=["']([^"']+)["']/i);
    if (valueMatch?.[1]) {
      choices.push(valueMatch[1]);
    }
  }
  return choices.length > 0 ? choices : ['otp'];
}
