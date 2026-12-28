import { Agent as HttpsAgent } from 'node:https';
import { log } from '../utils/logger';
import { UserVisibleError } from '../utils/errors';
import { apiErrorMessageFromPayload, classifyRestFailure, JumpServerApiError } from './apiError';
import { buildHttpSignatureHeaders, requestTargetOf } from './httpSignature';
import { createJumpServerFetch, type FetchLike, JUMPSERVER_CLIENT_USER_AGENT } from './restTransport';
import {
  cookiesForUrl,
  findCsrfCookie,
  mergeCookies,
  parseSetCookieHeader,
  resolveJumpServerUrl,
  type JumpServerCookie
} from './cookieJar';
import {
  buildOrigin
} from './urls';
import {
  DEFAULT_JUMPSERVER_TIMEOUTS,
  logRoute,
  type JumpServerTimeoutBudget,
  type JumpServerTimeouts
} from './kokoEndpoints';
import type { JumpServerSettingsWithPassword } from './types';

export interface JumpServerRestClientOptions extends Partial<JumpServerTimeouts> {
  sleep?: (ms: number) => Promise<void>;
  promptMfaCode?: (challenge: Record<string, unknown>) => Promise<string | undefined>;
  /** Called when a 401 forces a token reset, so the owner can drop caches. */
  onAuthReset?: () => void;
  /** Organization header value, owned by the client so setOrgId stays live. */
  getOrgId?: () => string;
}

/**
 * The HTTP half of JumpServerClient: Bearer login (with re-login after a 401),
 * Access Key HTTP signatures, cookie jar handling, request timeouts and MFA
 * retries. Kept separate from the client facade so transport policy can be
 * tested without any asset or KoKo state in scope.
 */
export class JumpServerRestClient {
  private authToken = '';
  private authInflight: Promise<string> | undefined;
  private restAuthEncoding: 'json' | 'form' | undefined;
  private cookies: JumpServerCookie[] = [];
  private readonly fetchImpl: FetchLike;
  private readonly agent: HttpsAgent | undefined;
  private readonly timeouts: JumpServerTimeouts;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly authMode: 'password' | 'accessKey';
  private readonly accessKeyId: string | undefined;
  private readonly accessKeySecret: string | undefined;
  private readonly promptMfaCode: ((challenge: Record<string, unknown>) => Promise<string | undefined>) | undefined;
  private readonly onAuthReset: (() => void) | undefined;
  private readonly getOrgId: (() => string) | undefined;

  constructor(
    private readonly settings: JumpServerSettingsWithPassword,
    fetchImpl: FetchLike | undefined,
    options: JumpServerRestClientOptions = {}
  ) {
    const { sleep, promptMfaCode, onAuthReset, getOrgId, ...timeouts } = options;
    this.authMode = settings.authMode === 'accessKey' ? 'accessKey' : 'password';
    this.accessKeyId = settings.accessKeyId?.trim() || undefined;
    this.accessKeySecret = settings.accessKeySecret || undefined;
    this.promptMfaCode = promptMfaCode;
    this.onAuthReset = onAuthReset;
    this.getOrgId = getOrgId;
    if (fetchImpl) {
      this.fetchImpl = fetchImpl;
    } else {
      // One warm TLS connection saves a full handshake on every REST call,
      // which is most of the latency of a connect on a far-away bastion.
      this.agent = new HttpsAgent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 8 });
      this.fetchImpl = createJumpServerFetch({ verifyTls: settings.verifyTls, agent: this.agent });
    }
    this.timeouts = { ...DEFAULT_JUMPSERVER_TIMEOUTS, ...timeouts };
    this.sleep = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  getAgent(): HttpsAgent | undefined {
    return this.agent;
  }

  getWebSocketTimeoutMs(): number {
    return this.timeouts.webSocketMs;
  }

  getAuthToken(): string {
    return this.authToken;
  }

  /** Force the next authenticatedRequest to log in again. */
  resetAuth(): void {
    this.resetRestAuth();
  }

  sleepFor(ms: number): Promise<void> {
    return this.sleep(ms);
  }

  getCookies(): JumpServerCookie[] {
    return this.cookies;
  }

  setCookies(cookies: JumpServerCookie[]): void {
    this.cookies = cookies;
  }

  isAccessKeyAuth(): boolean {
    return this.authMode === 'accessKey' && Boolean(this.accessKeyId && this.accessKeySecret);
  }

  /** Closes the keep-alive sockets. The client must not be used afterwards. */
  dispose(): void {
    this.agent?.destroy();
  }

  async ensureAuthToken(): Promise<string> {
    if (this.isAccessKeyAuth()) {
      // Access Key mode authenticates every request with an HTTP Signature;
      // there is no Bearer token to obtain.
      return '';
    }
    if (this.authToken) {
      log.info('REST bearer reused');
      return this.authToken;
    }
    if (this.authInflight) {
      return this.authInflight;
    }
    this.authInflight = this.loginRestBearer().finally(() => {
      this.authInflight = undefined;
    });
    return this.authInflight;
  }

  async authenticatedRequest(
    pathOrUrl: string,
    init: RequestInit = {},
    budget: JumpServerTimeoutBudget = 'request'
  ): Promise<Response> {
    await this.ensureAuthToken();
    const method = typeof init.method === 'string' ? init.method : 'GET';
    let response = await this.request(pathOrUrl, this.withRestHeaders(init), false, budget);
    // Access Key mode has no bearer session to refresh; a 401 there is a real
    // authentication failure and retrying would just double the request.
    if (!isUnauthorizedResponse(response) || this.isAccessKeyAuth()) {
      return await this.requireOkResponse(response, pathOrUrl, method);
    }
    this.resetRestAuth();
    await this.ensureAuthToken();
    response = await this.request(pathOrUrl, this.withRestHeaders(init), false, budget);
    return await this.requireOkResponse(response, pathOrUrl, method);
  }

  async request(
    pathOrUrl: string,
    init: RequestInit = {},
    requireOk = true,
    budget: JumpServerTimeoutBudget = 'request',
    allowedOrigins: string[] = []
  ): Promise<Response> {
    return this.sendRequestWithJar(pathOrUrl, init, requireOk, budget, allowedOrigins, this.cookies, 'if-no-auth');
  }

  private async sendRequestWithJar(
    pathOrUrl: string,
    init: RequestInit,
    requireOk: boolean,
    budget: JumpServerTimeoutBudget,
    allowedOrigins: string[],
    cookieJar: JumpServerCookie[],
    captureMode: 'always' | 'if-no-auth'
  ): Promise<Response> {
    const url = resolveJumpServerUrl(this.settings.baseUrl, pathOrUrl, allowedOrigins);
    const headers = headersToRecord(init.headers);
    const hasAuthHeader = hasHeader(headers, 'Authorization');
    const cookieHeader = cookiesForUrl(cookieJar, url);
    if (
      !this.isAccessKeyAuth() &&
      cookieHeader &&
      !hasHeader(headers, 'Cookie') &&
      !hasAuthHeader
    ) {
      headers.Cookie = cookieHeader;
    }
    if (!hasHeader(headers, 'Referer')) {
      headers.Referer = resolveJumpServerUrl(this.settings.baseUrl, '/');
    }
    if (!hasHeader(headers, 'Origin')) {
      headers.Origin = buildOrigin(this.settings.baseUrl);
    }
    const csrfCookie = findCsrfCookie(cookieJar);
    if (csrfCookie && !hasHeader(headers, 'X-CSRFToken')) {
      headers['X-CSRFToken'] = csrfCookie.value;
    }
    if (!hasHeader(headers, 'Date')) {
      headers.Date = rfc1123Date();
    }
    if (!hasHeader(headers, 'User-Agent')) {
      headers['User-Agent'] = JUMPSERVER_CLIENT_USER_AGENT;
    }
    if (this.isAccessKeyAuth() && this.accessKeyId && this.accessKeySecret) {
      // Sign the final URL (after resolveJumpServerUrl), including its query
      // string: `(request-target)` covers both path and search.
      const accept = getHeaderValue(headers, 'accept') ?? 'application/json';
      const signature = buildHttpSignatureHeaders({
        method: typeof init.method === 'string' ? init.method : 'GET',
        requestTarget: requestTargetOf(url),
        accessKeyId: this.accessKeyId,
        accessKeySecret: this.accessKeySecret,
        date: getHeaderValue(headers, 'date'),
        accept
      });
      setHeader(headers, 'Date', signature.Date);
      setHeader(headers, 'Accept', signature.Accept);
      setHeader(headers, 'Authorization', signature.Authorization);
    }
    const response = await withDeadline(
      (signal) => this.fetchImpl(url, { ...init, headers, signal }),
      budget === 'listing' ? this.timeouts.listingMs : this.timeouts.requestMs,
      budget,
      logRoute(url)
    );
    // Authenticated REST calls (Bearer/Signature) return anonymous Django
    // session cookies on some builds (e.g. v4.4.0); never let them clobber
    // the live KoKo web session jar.
    if (captureMode === 'always' || !hasAuthHeader) {
      this.captureCookiesInto(cookieJar, response, url);
    }
    if (requireOk && !response.ok) {
      return await this.requireOkResponse(
        response,
        pathOrUrl,
        typeof init.method === 'string' ? init.method : 'GET'
      );
    }
    return response;
  }

  async requireOkResponse(response: Response, pathOrUrl: string, method = 'GET'): Promise<Response> {
    if (response.ok) {
      return response;
    }
    const payload = await this.readErrorPayload(response);
    const route = logRoute(resolveJumpServerUrl(this.settings.baseUrl, pathOrUrl));
    const reason = classifyRestFailure(response.status);
    const detail = apiErrorMessageFromPayload(payload, `HTTP ${response.status}`);
    log.warn(`REST ${reason} (HTTP ${response.status}): ${route}`);
    throw new JumpServerApiError(detail, {
      statusCode: response.status,
      method,
      path: route,
      reason,
      details: payload
    });
  }

  restHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Date: rfc1123Date(),
      'User-Agent': JUMPSERVER_CLIENT_USER_AGENT
    };
    if (!this.isAccessKeyAuth()) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }
    const orgId = this.getOrgId?.();
    if (orgId) {
      headers['X-JMS-ORG'] = orgId;
    }
    return headers;
  }

  cookieHeader(): string {
    return cookiesForUrl(this.cookies, `${buildOrigin(this.settings.baseUrl)}/`);
  }

  private async loginRestBearer(): Promise<string> {
    log.info('REST bearer login');
    // Keep REST auth cookies isolated from the KoKo web session jar: on
    // JumpServer v4.4.0 the REST MFA session cookie cannot authenticate KoKo.
    const authCookies: JumpServerCookie[] = [];
    // A bastion answers exactly one of the two encodings; retrying the one
    // that worked last time saves a guaranteed-to-fail round trip on every
    // re-login after a 401.
    const encodings: Array<'json' | 'form'> = this.restAuthEncoding === 'form' ? ['form', 'json'] : ['json', 'form'];
    for (let index = 0; index < encodings.length; index += 1) {
      const encoding = encodings[index];
      const token = await this.postRestAuth(encoding, index === encodings.length - 1, authCookies);
      if (token) {
        this.authToken = token;
        this.restAuthEncoding = encoding;
        return this.authToken;
      }
    }
    throw new Error('JumpServer auth response did not include token.');
  }

  private async postRestAuth(
    encoding: 'json' | 'form',
    lastAttempt: boolean,
    authCookies: JumpServerCookie[],
    mfaCode?: string,
    mfaAttempted = false
  ): Promise<string | undefined> {
    const credentials: Record<string, string> = { username: this.settings.username, password: this.settings.password };
    if (mfaCode) {
      credentials.mfa_code = mfaCode;
    }
    const response = await this.sendRequestWithJar(
      '/api/v1/authentication/auth/',
      {
        method: 'POST',
        headers: {
          'content-type': encoding === 'json' ? 'application/json' : 'application/x-www-form-urlencoded',
          Accept: 'application/json'
        },
        body: encoding === 'json' ? JSON.stringify(credentials) : new URLSearchParams(credentials).toString()
      },
      false,
      'request',
      [],
      authCookies,
      'always'
    );
    // JumpServer answers an MFA challenge with 200 (v4.4.0), 400/403, or 401/428.
    // Clone the body so the normal error path can still read it.
    let challenge: Record<string, unknown> | undefined;
    if (
      response.ok ||
      response.status === 400 ||
      response.status === 401 ||
      response.status === 403 ||
      response.status === 428
    ) {
      try {
        const body = (await response.clone().json()) as unknown;
        if (body && typeof body === 'object' && !Array.isArray(body)) {
          challenge = body as Record<string, unknown>;
        }
      } catch {
        challenge = undefined;
      }
    }
    if (challenge && isMfaChallenge(challenge, response.headers.get('x-jms-mfa'))) {
      if (mfaCode || mfaAttempted) {
        throw new UserVisibleError('Multi-factor authentication was rejected. Check the code and try again.');
      }
      const data = challenge.data && typeof challenge.data === 'object' && !Array.isArray(challenge.data)
        ? (challenge.data as Record<string, unknown>)
        : undefined;
      const errorCode = typeof challenge.error === 'string' ? challenge.error.toLowerCase() : '';
      const responseCode = typeof challenge.code === 'string' ? challenge.code.toLowerCase() : '';
      const isChallengeEndpointFlow =
        (typeof data?.url === 'string' && data.url.trim().length > 0) ||
        errorCode === 'mfa_required' ||
        responseCode === 'mfa_required';
      const choices = Array.isArray(data?.choices)
        ? data.choices.map(String).filter(Boolean)
        : ['otp'];
      const mfaType = choices.includes('otp') ? 'otp' : (choices[0] || 'otp');
      const challengePayload: Record<string, unknown> = {
        ...challenge,
        source: 'rest',
        choices,
        mfaType,
        ...(typeof data?.url === 'string' ? { url: data.url } : {})
      };
      const code = await this.promptMfaCode?.(challengePayload);
      if (!code) {
        throw new UserVisibleError('Multi-factor authentication is required, but no code was provided.');
      }
      if (isChallengeEndpointFlow) {
        const challengeUrl = typeof data?.url === 'string' && data.url.trim()
          ? data.url.trim()
          : '/api/v1/authentication/mfa/challenge/';
        const challengeResp = await this.sendRequestWithJar(
          challengeUrl,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              Accept: 'application/json'
            },
            body: JSON.stringify({ type: mfaType, code })
          },
          false,
          'request',
          [],
          authCookies,
          'always'
        );
        if (!challengeResp.ok) {
          throw new UserVisibleError('Multi-factor authentication was rejected. Check the code and try again.');
        }
        try {
          const challengeBody = (await challengeResp.json()) as { token?: unknown };
          if (challengeBody && typeof challengeBody === 'object' && challengeBody.token) {
            return String(challengeBody.token);
          }
        } catch {
          // JumpServer v4.4.0 returns {"msg": "ok"} or empty body and expects a retry of /auth/.
        }
        return this.postRestAuth(encoding, lastAttempt, authCookies, undefined, true);
      }
      return this.postRestAuth(encoding, lastAttempt, authCookies, code, true);
    }
    if (!response.ok) {
      if (lastAttempt) {
        await this.requireOkResponse(response, '/api/v1/authentication/auth/', 'POST');
      }
      return undefined;
    }
    const body = await response.json() as { token?: unknown };
    if (body.token) {
      return String(body.token);
    }
    if (lastAttempt) {
      throw new JumpServerApiError(
        apiErrorMessageFromPayload(body, 'JumpServer auth response did not include token.'),
        {
          statusCode: response.status,
          method: 'POST',
          path: logRoute(resolveJumpServerUrl(this.settings.baseUrl, '/api/v1/authentication/auth/')),
          reason: classifyRestFailure(response.status),
          details: body
        }
      );
    }
    return undefined;
  }

  private async readErrorPayload(response: Response): Promise<unknown> {
    const raw = await response.text();
    if (!raw) {
      return undefined;
    }
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }

  private withRestHeaders(init: RequestInit): RequestInit {
    return {
      ...init,
      headers: {
        ...headersToRecord(init.headers),
        ...this.restHeaders()
      }
    };
  }

  private resetRestAuth(): void {
    this.authToken = '';
    this.onAuthReset?.();
  }

  private captureCookiesInto(cookieJar: JumpServerCookie[], response: Response, requestUrl: string): void {
    const setCookie = response.headers.get('set-cookie');
    if (!setCookie) {
      return;
    }
    mergeCookies(cookieJar, parseSetCookieHeader(setCookie, requestUrl));
  }
}

/**
 * Races `run` against a deadline and aborts it when the deadline wins. The
 * abort is what frees the socket; the race is what guarantees the caller gets
 * an answer even from a `fetchImpl` that ignores signals.
 */
async function withDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  budget: JumpServerTimeoutBudget,
  route: string
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      // The URL can carry a connection token, so it never reaches the message.
      const error = new Error(`JumpServer request timed out after ${timeoutMs}ms.`);
      // Which budget ran out is the whole diagnosis: a listing timeout means the
      // deployment is large, a request timeout means the bastion is wedged.
      log.warn(`REST ${budget} budget exhausted after ${timeoutMs}ms: ${route}`);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), expiry]);
  } finally {
    clearTimeout(timer);
  }
}

export function rfc1123Date(now = new Date()): string {
  return now.toUTCString().replace(/UTC$/, 'GMT');
}

/**
 * JumpServer signals a second authentication step either in the body
 * (`mfa_required`, `mfa_token`, ...) or with an `x-jms-mfa` response header.
 */
function isMfaChallenge(body: Record<string, unknown>, header: string | null): boolean {
  if (header) {
    return true;
  }
  if (body.mfa_required === true || body.mfa_required === 'true' || body.mfa_required === 1) {
    return true;
  }
  if (typeof body.error === 'string' && body.error.toLowerCase() === 'mfa_required') {
    return true;
  }
  if (typeof body.code === 'string' && body.code.toLowerCase() === 'mfa_required') {
    return true;
  }
  return typeof body.mfa_token === 'string' || typeof body.mfa_challenge === 'string';
}

function isUnauthorizedResponse(response: Response): boolean {
  return response.status === 401;
}

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) {
    return {};
  }
  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }
  return { ...headers };
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase());
}

function getHeaderValue(headers: Record<string, string>, name: string): string | undefined {
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : headers[key];
}

/** Set one canonical header and remove differently-cased duplicates. */
function setHeader(headers: Record<string, string>, name: string, value: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name.toLowerCase() && key !== name) {
      delete headers[key];
    }
  }
  headers[name] = value;
}
