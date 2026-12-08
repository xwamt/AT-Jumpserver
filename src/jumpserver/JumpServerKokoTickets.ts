import { apiErrorMessageFromPayload, classifyRestFailure, JumpServerApiError } from './apiError';
import { buildKokoBaseUrl, logRoute } from './kokoEndpoints';
import { JUMPSERVER_CLIENT_USER_AGENT } from './restTransport';
import type { JumpServerEndpoint, JumpServerSettingsWithPassword } from './types';
import { buildOrigin } from './urls';

export interface JumpServerKokoTicketHost {
  readonly settings: JumpServerSettingsWithPassword;
  getOrgId(): string;
  request(
    pathOrUrl: string,
    init?: RequestInit,
    requireOk?: boolean,
    budget?: 'request' | 'listing',
    allowedOrigins?: string[]
  ): Promise<Response>;
  ensureAuthToken(): Promise<string>;
  isAccessKeyAuth(): boolean;
  getAuthToken(): string;
  resetAuth(): void;
}

/**
 * KoKo 5.0 connect-ticket acquisition and its short-lived cache. The 401
 * retry lives here because a ticket request must keep its KoKo origin
 * allow-list, which means it cannot simply use the generic authenticated
 * request path.
 */
export class JumpServerKokoTickets {
  private readonly cache = new Map<string, { ticket: string; tokenId: string; expiresAt: number }>();
  private readonly inflight = new Map<string, Promise<string>>();

  constructor(private readonly host: JumpServerKokoTicketHost) {}

  clear(): void {
    this.cache.clear();
  }

  invalidate(tokenId: string, kind: 'terminal' | 'sftp'): void {
    this.cache.delete(`${tokenId}:${kind}`);
  }

  async create(input: {
    endpoint: JumpServerEndpoint;
    tokenId: string;
    orgId?: string;
  }): Promise<{ ticket: string; tokenId: string; expiresIn: number }> {
    await this.host.ensureAuthToken();
    const kokoBase = buildKokoBaseUrl(this.host.settings.baseUrl, input.endpoint);
    const kokoOrigin = buildOrigin(kokoBase);
    const url = `${kokoBase}/koko/api/connect-ticket/`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Referer: `${kokoOrigin}/`,
      Origin: kokoOrigin,
      'User-Agent': JUMPSERVER_CLIENT_USER_AGENT,
      'X-TZ': Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
    };
    if (!this.host.isAccessKeyAuth()) {
      headers.Authorization = `Bearer ${this.host.getAuthToken()}`;
    }
    const orgId = input.orgId ?? this.host.getOrgId();
    if (orgId) {
      headers['X-JMS-ORG'] = orgId;
    }
    const body = JSON.stringify({
      token_id: input.tokenId,
      org_id: orgId || ''
    });

    let response = await this.host.request(
      url,
      { method: 'POST', headers, body },
      false,
      'request',
      [kokoOrigin]
    );
    if (response.status === 401) {
      // This route bypasses `authenticatedRequest` because it needs the KoKo
      // origin allow-list, but a long-lived window can still hold an expired
      // REST Bearer here. Re-login once and retry with the refreshed header.
      // Access Key signatures have no session to refresh.
      if (!this.host.isAccessKeyAuth()) {
        this.host.resetAuth();
        await this.host.ensureAuthToken();
        headers.Authorization = `Bearer ${this.host.getAuthToken()}`;
        response = await this.host.request(
          url,
          { method: 'POST', headers, body },
          false,
          'request',
          [kokoOrigin]
        );
      }
    }

    if (response.status === 404) {
      throw new JumpServerApiError('KoKo connect-ticket endpoint not found (HTTP 404)', {
        statusCode: 404,
        method: 'POST',
        path: logRoute(url),
        reason: 'not-found'
      });
    }

    if (!response.ok) {
      throw new JumpServerApiError(`KoKo connect-ticket failed with HTTP ${response.status}`, {
        statusCode: response.status,
        method: 'POST',
        path: logRoute(url),
        reason: classifyRestFailure(response.status)
      });
    }

    const payload = (await response.json()) as { ticket?: unknown; token_id?: unknown; expires_in?: unknown };
    if (!payload.ticket) {
      throw new JumpServerApiError('KoKo connect-ticket response did not include ticket.', {
        statusCode: response.status,
        method: 'POST',
        path: logRoute(url),
        reason: 'unexpected-status',
        details: apiErrorMessageFromPayload(payload, 'missing ticket')
      });
    }

    return {
      ticket: String(payload.ticket),
      tokenId: String(payload.token_id || input.tokenId),
      expiresIn: typeof payload.expires_in === 'number' ? payload.expires_in : 1800
    };
  }

  async getOrCreate(endpoint: JumpServerEndpoint, tokenId: string, kind: 'terminal' | 'sftp'): Promise<string> {
    const cacheKey = `${tokenId}:${kind}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.ticket;
    }

    const inflight = this.inflight.get(cacheKey);
    if (inflight) {
      return inflight;
    }

    const promise = (async () => {
      const res = await this.create({ endpoint, tokenId });
      const ttlMs = res.expiresIn ? Math.min(25 * 60, res.expiresIn - 300) * 1000 : 25 * 60 * 1000;
      this.cache.set(cacheKey, {
        ticket: res.ticket,
        tokenId,
        expiresAt: Date.now() + Math.max(60_000, ttlMs)
      });
      return res.ticket;
    })().finally(() => {
      this.inflight.delete(cacheKey);
    });

    this.inflight.set(cacheKey, promise);
    return promise;
  }
}
