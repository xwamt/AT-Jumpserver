import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SELF_SIGNED_CERT, SELF_SIGNED_KEY } from '../../test-fixtures/selfSignedTls';
import { listenHttp, listenHttps, type TestServer } from './testHttpServer';
import {
  assetPathsFromNodes,
  cookiesForUrl,
  defaultWebSocketFactory,
  parseSetCookieHeader,
  resolveJumpServerUrl,
  buildConnectionTokenPayload,
  buildSftpConnectionTokenPayload,
  buildMysqlConnectionTokenPayload,
  buildRedisConnectionTokenPayload,
  buildKokoConnectUrl,
  buildKokoSftpWsUrl,
  buildKokoWsUrl,
  buildOrigin,
  ASSET_DETAIL_TTL_MS,
  DEFAULT_CONNECT_OPTIONS,
  DEFAULT_MYSQL_CONNECT_OPTIONS,
  DEFAULT_REDIS_CONNECT_OPTIONS,
  DEFAULT_SFTP_CONNECT_OPTIONS,
  extractAssetTreeNodes,
  JumpServerApiError,
  JumpServerClient,
  isKokoLoginRedirect,
  normalizeJumpServerAsset,
  parseCsrfMiddlewareToken,
  resolveFirstUsableAccount,
  resolveUsableAccounts
} from '../../src/jumpserver/JumpServerClient';
import { DEFAULT_ORG_ID, GLOBAL_ORG_ID } from '../../src/jumpserver/orgs';
import { buildHttpSignatureHeaders, requestTargetOf } from '../../src/jumpserver/httpSignature';

describe('JumpServerClient pure helpers', () => {
  it('builds browser origin from baseUrl', () => {
    expect(buildOrigin('https://jumpserver.example.com/root')).toBe('https://jumpserver.example.com');
  });

  it('builds KoKo connect page URL', () => {
    expect(buildKokoConnectUrl('https://jumpserver.example.com/', 'token-1', 1000)).toBe(
      'https://jumpserver.example.com/koko/connect/?disableautohash=false&token=token-1&_=1000'
    );
  });

  it('builds KoKo websocket URL from smart endpoint', () => {
    expect(
      buildKokoWsUrl('https://jumpserver.example.com', { host: 'koko.example.com', https_port: 8443 }, 'token-1', 1000)
    ).toBe('wss://koko.example.com:8443/koko/ws/terminal/?disableautohash=false&token=token-1&_=1000');
  });

  it('builds KoKo SFTP websocket URL from smart endpoint', () => {
    expect(
      buildKokoSftpWsUrl('https://jumpserver.example.com', { host: 'koko.example.com', https_port: 8443 }, 'token-1', 1000)
    ).toBe('wss://koko.example.com:8443/koko/ws/sftp/?token=token-1&_=1000');
  });

  it('parses csrfmiddlewaretoken from JumpServer login HTML', () => {
    expect(parseCsrfMiddlewareToken('<input name="csrfmiddlewaretoken" value="csrf-1">')).toBe('csrf-1');
  });

  it('treats only login paths as KoKo login redirects', () => {
    expect(isKokoLoginRedirect('/core/auth/login/?next=/koko/connect/')).toBe(true);
    expect(isKokoLoginRedirect('/auth/login/')).toBe(true);
    expect(isKokoLoginRedirect('/koko/elfinder/?token=token-1')).toBe(false);
    expect(isKokoLoginRedirect(null)).toBe(false);
  });

  it('normalizes JumpServer assets like Ahell', () => {
    expect(
      normalizeJumpServerAsset({
        id: 'asset-1',
        name: 'web-1',
        address: '10.0.0.10',
        platform: { name: 'Linux' },
        category: { value: 'host' },
        type: { value: 'server' },
        nodes: [{ name: 'Production' }, { name: 'Web' }],
        zone: { name: 'zone-a' },
        protocols: [{ name: 'ssh' }]
      })
    ).toMatchObject({
      id: 'asset-1',
      name: 'web-1',
      nodePath: ['Production', 'Web'],
      zoneName: 'zone-a',
      protocolNames: ['ssh']
    });
  });

  it('normalizes multi-level JumpServer node paths from display path fields', () => {
    expect(
      normalizeJumpServerAsset({
        id: 'asset-1',
        name: 'gateway02',
        address: '11.0.139.162',
        nodes_display: '/Default/Production/Gateway',
        protocols: [{ name: 'ssh' }]
      })
    ).toMatchObject({
      nodePath: ['Default', 'Production', 'Gateway'],
      zoneName: 'Gateway'
    });
  });

  it('normalizes multi-level JumpServer node paths from node full values', () => {
    expect(
      normalizeJumpServerAsset({
        id: 'asset-1',
        name: 'gateway02',
        address: '11.0.139.162',
        nodes: [
          { id: 'node-1', name: 'Gateway', full_value: '/Default/Production/Gateway' },
          { id: 'node-2', name: 'Short' }
        ],
        protocols: [{ name: 'ssh' }]
      })
    ).toMatchObject({
      nodePath: ['Default', 'Production', 'Gateway'],
      zoneName: 'Gateway'
    });
  });

  it('rebuilds JumpServer zTree flat node responses into parent-child paths', () => {
    const nodes = extractAssetTreeNodes([
      { id: 'default-key', name: 'DEFAULT (42)', pId: '', isParent: true, meta: { type: 'node', data: { id: 'node-default', key: 'default-key', value: 'DEFAULT' } } },
      { id: 'prod-key', name: 'PROD (31)', pId: 'default-key', isParent: true, meta: { type: 'node', data: { id: 'node-prod', key: 'prod-key', value: 'PROD' } } },
      { id: 'middleware-key', name: 'Middleware (5)', pId: 'prod-key', isParent: true, meta: { type: 'node', data: { id: 'node-middleware', key: 'middleware-key', value: 'Middleware' } } },
      { id: 'asset-1', name: 'gateway02', pId: 'middleware-key', isParent: false, meta: { type: 'asset' } }
    ]);

    expect(nodes.map((node) => node.path)).toEqual([
      ['DEFAULT (42)'],
      ['DEFAULT (42)', 'PROD (31)'],
      ['DEFAULT (42)', 'PROD (31)', 'Middleware (5)']
    ]);
    expect(nodes.at(-1)?.assetIds).toEqual(['asset-1']);
  });

  it('rebuilds flat JumpServer node responses that use parent fields', () => {
    const nodes = extractAssetTreeNodes([
      { id: 'node-default', name: 'DEFAULT', parent: null, meta: { type: 'node', data: { id: 'node-default', key: 'node-default', value: 'DEFAULT', parent: '' } } },
      { id: 'node-prod', name: 'PROD', parent: 'node-default', meta: { type: 'node', data: { id: 'node-prod', key: 'node-prod', value: 'PROD', parent: 'node-default' } } },
      { id: 'node-service', name: 'service', parent: 'node-prod', meta: { type: 'node', data: { id: 'node-service', key: 'node-service', value: 'service', parent: 'node-prod' } } },
      { id: 'asset-1', name: 'gateway02', parent: 'node-service', meta: { type: 'asset', data: { id: 'asset-1', parent: 'node-service' } } }
    ]);

    expect(nodes.map((node) => node.path)).toEqual([
      ['DEFAULT'],
      ['DEFAULT', 'PROD'],
      ['DEFAULT', 'PROD', 'service']
    ]);
    expect(nodes.at(-1)?.assetIds).toEqual(['asset-1']);
  });

  it('selects a usable account with alias metadata without exposing account choice to users', () => {
    expect(
      resolveFirstUsableAccount({
        permed_accounts: [
          { id: 'account-1', alias: '@virtual', username: 'virtual', has_secret: true },
          { id: 'account-2', alias: 'mysql-root', username: 'root', has_secret: true },
          { id: 'account-3', name: 'deploy' }
        ]
      })
    ).toEqual({ kind: 'managed', id: 'account-2', alias: 'mysql-root', username: 'root', hasSecret: true });
  });

  it('resolves @INPUT alias account without throwing when only alias accounts exist', () => {
    expect(
      resolveFirstUsableAccount({
        permed_accounts: [
          { alias: '@INPUT' }
        ]
      })
    ).toEqual({ kind: 'alias', alias: '@INPUT' });
  });

  it('returns all usable managed and alias accounts in priority order without duplicates', () => {
    expect(
      resolveUsableAccounts({
        permed_accounts: [
          { id: 'acc-no-secret', username: 'readonly', has_secret: false },
          { id: 'acc-secret', alias: 'ops', username: 'ubuntu', has_secret: true },
          { id: 'acc-secret', alias: 'ops', username: 'ubuntu', has_secret: true },
          { alias: '@INPUT' },
          { alias: '@USER', id: 'user-alias', username: 'alan' }
        ]
      })
    ).toEqual([
      { kind: 'managed', id: 'acc-secret', alias: 'ops', username: 'ubuntu', hasSecret: true },
      { kind: 'managed', id: 'acc-no-secret', username: 'readonly', hasSecret: false },
      { kind: 'alias', alias: '@INPUT' },
      { kind: 'alias', alias: '@USER', id: 'user-alias', username: 'alan' }
    ]);
  });

  it('builds connection-token payload for @INPUT with account and input_username', () => {
    const payload = buildConnectionTokenPayload({
      assetId: 'asset-1',
      account: { kind: 'alias', alias: '@INPUT', inputUsername: 'dev-user', inputSecret: 'dev-pass' },
      protocol: 'ssh'
    });
    expect(payload.account).toBe('@INPUT');
    expect(payload.input_username).toBe('dev-user');
    expect(payload.input_secret).toBe('dev-pass');
  });

  it('builds connection-token payload for @USER and @ANON without input_username', () => {
    const payloadUser = buildConnectionTokenPayload({
      assetId: 'asset-1',
      account: { kind: 'alias', alias: '@USER' },
      protocol: 'ssh'
    });
    expect(payloadUser.account).toBe('@USER');
    expect('input_username' in payloadUser).toBe(false);

    const payloadAnon = buildConnectionTokenPayload({
      assetId: 'asset-1',
      account: { kind: 'alias', alias: '@ANON' },
      protocol: 'ssh'
    });
    expect(payloadAnon.account).toBe('@ANON');
    expect('input_username' in payloadAnon).toBe(false);
  });

  it('builds connection-token payload for managed accounts byte-for-byte identical to legacy behavior', () => {
    const payloadManaged = buildConnectionTokenPayload({
      assetId: 'asset-1',
      account: { kind: 'managed', id: 'account-1', username: 'root' },
      protocol: 'ssh'
    });
    expect(payloadManaged).toEqual({
      asset: 'asset-1',
      account: 'account-1',
      protocol: 'ssh',
      input_username: 'root',
      input_secret: '',
      connect_method: 'web_cli',
      connect_options: DEFAULT_CONNECT_OPTIONS
    });
  });

  it('builds Ahell-compatible connection-token payload', () => {
    expect(
      buildConnectionTokenPayload({
        assetId: 'asset-1',
        account: { id: 'account-1', username: 'root' },
        protocol: 'ssh'
      })
    ).toEqual({
      asset: 'asset-1',
      account: 'account-1',
      protocol: 'ssh',
      input_username: 'root',
      input_secret: '',
      connect_method: 'web_cli',
      connect_options: DEFAULT_CONNECT_OPTIONS
    });
  });


  it('builds MySQL db_client connection-token payload with account alias', () => {
    expect(buildMysqlConnectionTokenPayload({
      assetId: 'mysql-1',
      account: { id: 'account-id-1', alias: 'mysql-alias', username: 'root', hasSecret: true }
    })).toEqual({
      asset: 'mysql-1',
      account: 'mysql-alias',
      protocol: 'mysql',
      input_username: 'root',
      input_secret: '',
      connect_method: 'db_client',
      connect_options: DEFAULT_MYSQL_CONNECT_OPTIONS
    });
  });

  it('builds Redis db_client connection-token payload with account alias', () => {
    const redisPayload = buildRedisConnectionTokenPayload({
      assetId: 'redis-1',
      account: { id: 'acc-1', alias: '@redis', username: 'redis' }
    });
    expect(redisPayload).toEqual({
      asset: 'redis-1',
      account: '@redis',
      protocol: 'redis',
      input_username: 'redis',
      input_secret: '',
      connect_method: 'db_client',
      connect_options: DEFAULT_REDIS_CONNECT_OPTIONS
    });
    expect(buildConnectionTokenPayload({
      assetId: 'redis-1',
      account: { id: 'acc-1', alias: '@redis', username: 'redis' },
      protocol: 'redis'
    })).toEqual(redisPayload);
  });

  it('builds SFTP connection-token payload with the probe-confirmed method', () => {
    expect(buildSftpConnectionTokenPayload({
      assetId: 'asset-1',
      account: { id: 'account-1', username: 'root' }
    })).toEqual({
      asset: 'asset-1',
      account: 'account-1',
      protocol: 'sftp',
      input_username: 'root',
      input_secret: '',
      connect_method: 'web_sftp',
      connect_options: DEFAULT_SFTP_CONNECT_OPTIONS
    });
  });

  it('prefers account alias over id for SSH and SFTP connection-token payloads (JumpServer v4.4.0)', () => {
    expect(buildConnectionTokenPayload({
      assetId: 'asset-1',
      account: { kind: 'managed', id: 'uuid-1', alias: 'ubuntu', username: 'ubuntu', hasSecret: true },
      protocol: 'ssh'
    })).toMatchObject({ account: 'ubuntu', protocol: 'ssh' });

    expect(buildSftpConnectionTokenPayload({
      assetId: 'asset-1',
      account: { kind: 'managed', id: 'uuid-1', alias: 'ubuntu', username: 'ubuntu', hasSecret: true }
    })).toMatchObject({ account: 'ubuntu', protocol: 'sftp' });
  });

  it('retries connection-token creation with account.id when alias fails with perm_account_invalid', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/authentication/auth/')) {
        return jsonResponse({ token: 'bearer-1' });
      }
      bodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
      if (bodies.length === 1) {
        return jsonResponse(
          { code: 'perm_account_invalid', detail: 'Account not found' },
          { status: 400 }
        );
      }
      return jsonResponse({ id: 'token-fallback' }, { status: 201 });
    });
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await expect(client.createConnectionToken({
      assetId: 'asset-1',
      account: { kind: 'managed', id: 'uuid-1', alias: 'ubuntu', username: 'ubuntu', hasSecret: true },
      protocol: 'ssh'
    })).resolves.toEqual({ id: 'token-fallback', personalCredentialId: undefined });
    expect(bodies[0].account).toBe('ubuntu');
    expect(bodies[1].account).toBe('uuid-1');
  });
});

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...(init.headers || {}) },
    ...init
  });
}

function textResponse(body: string, init: ResponseInit = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/html', ...(init.headers || {}) },
    ...init
  });
}

describe('JumpServerClient full asset pagination', () => {
  const settings = {
    baseUrl: 'https://jumpserver.example.com',
    orgId: '',
    username: 'alan',
    password: 'secret',
    verifyTls: true
  };

  function assetRecords(offset: number, size: number): Array<Record<string, string>> {
    return Array.from({ length: size }, (_unused, index) => ({
      id: `asset-${offset + index}`,
      name: `host-${offset + index}`
    }));
  }

  function readOffset(url: string): number {
    return Number(new URL(url).searchParams.get('offset') ?? '0');
  }

  function readLimit(url: string): number {
    return Number(new URL(url).searchParams.get('limit') ?? '0');
  }

  /** Serves `total` assets, page by page, the way JumpServer's DRF paginator does. */
  function pagedJumpServer(total: number, options: { reportCount?: boolean; includeNext?: boolean; delayMs?: number } = {}) {
    const state = { inFlight: 0, peakInFlight: 0, pageRequests: [] as number[], treeRequests: 0 };
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/authentication/auth/')) {
        return jsonResponse({ token: 'bearer-1' });
      }
      if (url.includes('all-with-assets')) {
        state.treeRequests += 1;
        return jsonResponse([]);
      }
      state.inFlight += 1;
      state.peakInFlight = Math.max(state.peakInFlight, state.inFlight);
      const offset = readOffset(url);
      const limit = readLimit(url);
      state.pageRequests.push(offset);
      if (options.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
      state.inFlight -= 1;
      const results = assetRecords(offset, Math.max(0, Math.min(limit, total - offset)));
      if (options.reportCount === false) {
        return jsonResponse(results);
      }
      const next = options.includeNext && offset + limit < total
        ? `https://jumpserver.example.com/api/v1/perms/users/self/assets/?all=1&display=1&limit=${limit}&offset=${offset + limit}`
        : null;
      return jsonResponse(options.includeNext ? { count: total, results, next } : { count: total, results });
    });
    return { fetchMock, state };
  }

  it('keeps paging until every asset JumpServer reports has been fetched', async () => {
    const { fetchMock, state } = pagedJumpServer(450);
    const client = new JumpServerClient(settings, fetchMock);

    const inventory = await client.listAllAssets({ pageSize: 200, treePaths: new Map() });

    expect(inventory.assets).toHaveLength(450);
    expect(inventory.total).toBe(450);
    expect(inventory.truncated).toBe(false);
    expect(inventory.assets.at(-1)?.id).toBe('asset-449');
    expect([...state.pageRequests].sort((a, b) => a - b)).toEqual([0, 200, 400]);
  });

  it('fetches the remaining pages concurrently but within the configured cap', async () => {
    const { fetchMock, state } = pagedJumpServer(2000, { delayMs: 5 });
    const client = new JumpServerClient(settings, fetchMock);

    await client.listAllAssets({ pageSize: 200, concurrency: 4, treePaths: new Map() });

    expect(state.peakInFlight).toBeGreaterThan(1);
    expect(state.peakInFlight).toBeLessThanOrEqual(4);
  });

  it('still pages concurrently when DRF sends both a count and a next link', async () => {
    const { fetchMock, state } = pagedJumpServer(2000, { includeNext: true, delayMs: 5 });
    const client = new JumpServerClient(settings, fetchMock);

    const inventory = await client.listAllAssets({ pageSize: 200, concurrency: 4, treePaths: new Map() });

    expect(inventory.assets).toHaveLength(2000);
    expect(inventory.truncated).toBe(false);
    expect(state.peakInFlight).toBeGreaterThan(1);
    expect(state.peakInFlight).toBeLessThanOrEqual(4);
  });

  it('stops at the safety cap when JumpServer reports an impossible total', async () => {
    const { fetchMock, state } = pagedJumpServer(1000);
    const client = new JumpServerClient(settings, fetchMock);

    const inventory = await client.listAllAssets({ pageSize: 200, maxAssets: 500, treePaths: new Map() });

    expect(inventory.assets).toHaveLength(500);
    expect(inventory.total).toBe(1000);
    expect(inventory.truncated).toBe(true);
    expect(state.pageRequests).toHaveLength(3);
  });

  it('walks pages one at a time when JumpServer omits the count', async () => {
    const { fetchMock, state } = pagedJumpServer(450, { reportCount: false });
    const client = new JumpServerClient(settings, fetchMock);

    const inventory = await client.listAllAssets({ pageSize: 200, treePaths: new Map() });

    expect(inventory.assets).toHaveLength(450);
    expect(inventory.total).toBe(450);
    expect(inventory.truncated).toBe(false);
    expect(state.pageRequests).toEqual([0, 200, 400]);
  });

  it('fetches the node tree once no matter how many pages it walks', async () => {
    const { fetchMock, state } = pagedJumpServer(1000);
    const client = new JumpServerClient(settings, fetchMock);

    await client.listAllAssets({ pageSize: 200 });

    expect(state.treeRequests).toBe(1);
  });

  it('drops assets a shifting paginator handed back twice', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/authentication/auth/')) {
        return jsonResponse({ token: 'bearer-1' });
      }
      // Both pages contain asset-1; a real paginator does this when a row is
      // inserted between page requests.
      return jsonResponse({
        count: 4,
        results: readOffset(url) === 0
          ? [{ id: 'asset-1', name: 'a' }, { id: 'asset-2', name: 'b' }]
          : [{ id: 'asset-1', name: 'a' }, { id: 'asset-3', name: 'c' }]
      });
    });
    const client = new JumpServerClient(settings, fetchMock);

    const inventory = await client.listAllAssets({ pageSize: 2, treePaths: new Map() });

    expect(inventory.assets.map((asset) => asset.id)).toEqual(['asset-1', 'asset-2', 'asset-3']);
  });

  it('does not loop forever when a reported page comes back empty', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/authentication/auth/')) {
        return jsonResponse({ token: 'bearer-1' });
      }
      return jsonResponse(readOffset(url) === 0
        ? { count: 100_000, results: [{ id: 'asset-1', name: 'a' }] }
        : { count: 100_000, results: [] });
    });
    const client = new JumpServerClient(settings, fetchMock);

    const inventory = await client.listAllAssets({ pageSize: 1, maxAssets: 5, treePaths: new Map() });

    expect(inventory.assets.map((asset) => asset.id)).toEqual(['asset-1']);
    expect(inventory.total).toBe(100_000);
    expect(inventory.truncated).toBe(true);
  });

  it('follows a DRF next link rewritten onto the configured origin when the count is absent', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({
        next: 'https://internal.example.com/api/v1/perms/users/self/assets/?all=1&display=1&limit=1&offset=1',
        results: [{ id: 'asset-0', name: 'a' }]
      }))
      .mockResolvedValueOnce(jsonResponse({
        next: null,
        results: [{ id: 'asset-1', name: 'b' }]
      }));
    const client = new JumpServerClient(settings, fetchMock);

    const inventory = await client.listAllAssets({ pageSize: 1, treePaths: new Map() });

    expect(inventory.assets.map((asset) => asset.id)).toEqual(['asset-0', 'asset-1']);
    const called = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(called.some((url) => url.startsWith('https://jumpserver.example.com/api/v1/perms/users/self/assets/') && url.includes('offset=1'))).toBe(true);
    expect(called.every((url) => !url.includes('internal.example.com'))).toBe(true);
  });

  it('stops when JumpServer repeats the same list page', async () => {
    const page = [{ id: 'asset-0', name: 'a' }];
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockImplementation(async () => jsonResponse(page));
    const client = new JumpServerClient(settings, fetchMock);

    const inventory = await client.listAllAssets({ pageSize: 1, maxAssets: 50, treePaths: new Map() });

    expect(inventory.assets).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/self/assets/')).length).toBeLessThan(5);
  });

  it('retries a throttled asset page using the JumpServer wait hint', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({ detail: 'Expected available in 0 second' }, { status: 429 }))
      .mockResolvedValueOnce(jsonResponse({ results: [{ id: 'asset-0', name: 'a' }], count: 1 }));
    const client = new JumpServerClient(settings, fetchMock, { sleep: async () => undefined });

    const inventory = await client.listAllAssets({ pageSize: 200, treePaths: new Map() });

    expect(inventory.assets).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/self/assets/')).length).toBe(2);
  });
});

describe('JumpServerClient node tree reuse', () => {
  const settings = {
    baseUrl: 'https://jumpserver.example.com',
    orgId: '',
    username: 'alan',
    password: 'secret',
    verifyTls: true
  };

  it('derives asset paths from nodes the caller already fetched', () => {
    expect(
      assetPathsFromNodes([
        { id: 'n1', name: 'PROD', bastionId: 'b1', path: ['DEFAULT', 'PROD'], assetIds: ['asset-1', 'asset-2'], raw: {} },
        { id: 'n2', name: 'UAT', bastionId: 'b1', path: ['DEFAULT', 'UAT'], assetIds: ['asset-3'], raw: {} }
      ])
    ).toEqual(new Map([
      ['asset-1', ['DEFAULT', 'PROD']],
      ['asset-2', ['DEFAULT', 'PROD']],
      ['asset-3', ['DEFAULT', 'UAT']]
    ]));
  });

  it('skips the node tree endpoint when the caller injects the paths', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({ results: [{ id: 'asset-1', name: 'web-1' }], count: 1 }));
    const client = new JumpServerClient(settings, fetchMock);

    const assets = await client.listAssets({
      limit: 200,
      offset: 0,
      treePaths: new Map([['asset-1', ['DEFAULT', 'PROD']]])
    });

    expect(assets[0]).toMatchObject({ nodePath: ['DEFAULT', 'PROD'], zoneName: 'PROD' });
    expect(fetchMock.mock.calls.map(([url]) => url as string).filter((url) => url.includes('all-with-assets'))).toEqual([]);
  });

  it('verifies the account against the user profile without listing anything', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'user-1', username: 'alan' }));
    const client = new JumpServerClient(settings, fetchMock);

    await expect(client.getUserProfile()).resolves.toMatchObject({ username: 'alan' });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://jumpserver.example.com/api/v1/authentication/auth/',
      'https://jumpserver.example.com/api/v1/users/profile/'
    ]);
  });
});

describe('JumpServerClient timeouts', () => {
  const settings = {
    baseUrl: 'https://jumpserver.example.com',
    orgId: '',
    username: 'alan',
    password: 'secret',
    verifyTls: true
  };

  function hang(): Promise<Response> {
    return new Promise<Response>(() => undefined);
  }

  it('gives up on a JumpServer that accepts the request and never answers', async () => {
    const client = new JumpServerClient(settings, () => hang(), { requestMs: 20 });

    await expect(client.ensureAuthToken()).rejects.toThrow(/timed out after 20ms/i);
  });

  it('aborts the underlying request when the deadline passes', async () => {
    let seen: AbortSignal | undefined;
    const client = new JumpServerClient(settings, (_url, init) => {
      seen = init?.signal ?? undefined;
      return hang();
    }, { requestMs: 20 });

    await expect(client.ensureAuthToken()).rejects.toThrow(/timed out/i);
    expect(seen?.aborted).toBe(true);
  });

  it('keeps the JumpServer URL out of the timeout message so tokens cannot leak', async () => {
    const client = new JumpServerClient(settings, () => hang(), { requestMs: 20 });

    await expect(
      client.getSmartEndpoint('super-secret-token')
    ).rejects.toThrow(/^JumpServer request timed out after 20ms\.$/);
  });

  it('gives bulk listings a longer budget than ordinary REST calls', async () => {
    const client = new JumpServerClient(settings, (url) =>
      url.includes('/authentication/auth/') ? Promise.resolve(jsonResponse({ token: 'bearer-1' })) : hang(),
    { requestMs: 10, listingMs: 300 });

    const startedAt = Date.now();
    await expect(client.listAssetNodes()).rejects.toThrow(/timed out after 300ms/i);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(150);
  });

  it('does not arm a timer that outlives a request that answered in time', async () => {
    const client = new JumpServerClient(settings, () => Promise.resolve(jsonResponse({ token: 'bearer-1' })), {
      requestMs: 20
    });

    await expect(client.ensureAuthToken()).resolves.toBe('bearer-1');
    // A leaked 20ms timer would keep the event loop busy past its own deadline.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(client.cookieHeader()).toBe('');
  });
});

describe('defaultWebSocketFactory', () => {
  const listeners: net.Server[] = [];
  const accepted: net.Socket[] = [];

  afterEach(async () => {
    // net.Server.close() waits for accepted sockets, and a silent server never
    // releases them on its own.
    accepted.splice(0).forEach((socket) => socket.destroy());
    await Promise.all(listeners.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  });

  async function acceptAndStaySilent(): Promise<number> {
    const server = net.createServer((socket) => accepted.push(socket));
    listeners.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  it('gives up on a KoKo handshake that never completes', async () => {
    const port = await acceptAndStaySilent();

    await expect(
      defaultWebSocketFactory(`ws://127.0.0.1:${port}/koko/ws/terminal/`, {}, 40)
    ).rejects.toThrow(/timed out after 40ms/i);
  });

  it('detaches its handshake listeners once the socket is open', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1', handleProtocols: () => 'JMS-KOKO' });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const port = (server.address() as AddressInfo).port;

    const socket = await defaultWebSocketFactory(`ws://127.0.0.1:${port}/koko/ws/terminal/`, {}, 2000);

    expect(socket.listenerCount('open')).toBe(0);
    // A late failure must not reach the settled handshake promise, and must not
    // crash the extension host for want of an 'error' listener.
    expect(() => socket.emit('error', new Error('late failure'))).not.toThrow();
    socket.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});

describe('JumpServerClient health and orgs', () => {
  const settings = {
    baseUrl: 'https://jumpserver.example.com',
    orgId: '',
    username: 'alan',
    password: 'secret',
    verifyTls: true
  };

  it('reads health, orgs, and the current org', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'ok' }))
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({ results: [{ id: DEFAULT_ORG_ID, name: 'Default' }] }))
      .mockResolvedValueOnce(jsonResponse({ id: DEFAULT_ORG_ID, name: 'Default' }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await expect(client.healthCheck()).resolves.toEqual({ status: 'ok' });
    const orgs = await client.listAccessibleOrgs();
    expect(orgs).toEqual([{ id: DEFAULT_ORG_ID, name: 'Default' }]);
    await expect(client.getCurrentOrg()).resolves.toMatchObject({ id: DEFAULT_ORG_ID, name: 'Default' });
    expect(fetchMock).toHaveBeenNthCalledWith(1, 'https://jumpserver.example.com/api/health/', expect.any(Object));
    expect(fetchMock).toHaveBeenNthCalledWith(3, 'https://jumpserver.example.com/api/v1/orgs/orgs/', expect.any(Object));
    expect(fetchMock).toHaveBeenNthCalledWith(4, 'https://jumpserver.example.com/api/v1/orgs/orgs/current/', expect.any(Object));
  });

  it('treats a missing health endpoint as optional', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('', { status: 404 }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await expect(client.healthCheck()).resolves.toEqual({ skipped: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes('/authentication/auth/'))).toBe(true);
    const [, init] = fetchMock.mock.calls[0];
    expect((init as RequestInit).headers).not.toEqual(expect.objectContaining({ Authorization: expect.anything() }));
  });

  it('follows a rewritten org list next link', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({
        count: 2,
        next: 'https://internal.example.com/api/v1/orgs/orgs/?limit=1&cursor=page-2',
        results: [{ id: DEFAULT_ORG_ID, name: 'Default' }]
      }))
      .mockResolvedValueOnce(jsonResponse({
        count: 2,
        next: null,
        results: [{ id: 'org-prod', name: 'Prod' }]
      }));
    const client = new JumpServerClient(settings, fetchMock);

    const orgs = await client.listAccessibleOrgs();

    expect(orgs).toEqual([
      { id: DEFAULT_ORG_ID, name: 'Default' },
      { id: 'org-prod', name: 'Prod' }
    ]);
    const called = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(called.some((url) => url === 'https://jumpserver.example.com/api/v1/orgs/orgs/?limit=1&cursor=page-2')).toBe(true);
    expect(called.every((url) => !url.includes('internal.example.com'))).toBe(true);
  });

  it('walks org pages by offset when count is present and next is missing', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({
        count: 2,
        results: [{ id: DEFAULT_ORG_ID, name: 'Default' }]
      }))
      .mockResolvedValueOnce(jsonResponse({
        count: 2,
        results: [{ id: 'org-prod', name: 'Prod' }]
      }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await expect(client.listAccessibleOrgs()).resolves.toEqual([
      { id: DEFAULT_ORG_ID, name: 'Default' },
      { id: 'org-prod', name: 'Prod' }
    ]);
    const called = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(called.some((url) => url.includes('/api/v1/orgs/orgs/') && url.includes('offset=1'))).toBe(true);
  });

  it('skips org list entries that have no id', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({
        results: [
          { name: 'Nameless' },
          { id: DEFAULT_ORG_ID, name: 'Default' },
          { id: '', name: 'Empty' }
        ]
      }));
    const client = new JumpServerClient(settings, fetchMock);

    await expect(client.listAccessibleOrgs()).resolves.toEqual([{ id: DEFAULT_ORG_ID, name: 'Default' }]);
  });

  it('lists organizations under the global org header even when a saved org is set', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({ results: [{ id: DEFAULT_ORG_ID, name: 'Default' }] }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: 'gone-org',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await client.listAccessibleOrgs();

    const orgListCalls = fetchMock.mock.calls.filter(([url]) => {
      const value = String(url);
      return value.includes('/api/v1/orgs/orgs/') && !value.includes('/current/');
    });
    expect(orgListCalls).toHaveLength(1);
    const headers = (orgListCalls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers['X-JMS-ORG']).toBe(GLOBAL_ORG_ID);
    expect(headers['X-JMS-ORG']).not.toBe('gone-org');
  });

  it('retries org listing without an org header after a forbidden global-org response', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({ detail: 'org forbidden' }, { status: 403 }))
      .mockResolvedValueOnce(jsonResponse({ results: [{ id: DEFAULT_ORG_ID, name: 'Default' }] }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: 'gone-org',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await expect(client.listAccessibleOrgs()).resolves.toEqual([{ id: DEFAULT_ORG_ID, name: 'Default' }]);

    const orgListCalls = fetchMock.mock.calls.filter(([url]) => {
      const value = String(url);
      return value.includes('/api/v1/orgs/orgs/') && !value.includes('/current/');
    });
    expect(orgListCalls).toHaveLength(2);
    const firstHeaders = (orgListCalls[0][1] as RequestInit).headers as Record<string, string>;
    const secondHeaders = (orgListCalls[1][1] as RequestInit).headers as Record<string, string>;
    expect(firstHeaders['X-JMS-ORG']).toBe(GLOBAL_ORG_ID);
    expect(secondHeaders).not.toHaveProperty('X-JMS-ORG');
  });

  it('falls back to profile workbench_orgs (excluding root/global) when org listing is forbidden for non-admin users', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/api/v1/authentication/auth/') {
        return jsonResponse({ token: 'bearer-1' });
      }
      if (pathname === '/api/v1/orgs/orgs/') {
        return jsonResponse({ detail: 'permission denied' }, { status: 403 });
      }
      if (pathname === '/api/v1/users/profile/') {
        return jsonResponse({
          id: 'user-1',
          workbench_orgs: [
            { id: GLOBAL_ORG_ID, name: 'All organizations', is_root: true },
            { id: DEFAULT_ORG_ID, name: 'DEFAULT', is_default: true, is_root: false }
          ]
        });
      }
      return jsonResponse({});
    });
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'bastion',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await expect(client.listAccessibleOrgs()).resolves.toEqual([
      { id: DEFAULT_ORG_ID, name: 'DEFAULT' }
    ]);
  });

  it('falls back to /orgs/orgs/current/ when org listing is forbidden and profile has no org lists', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/api/v1/authentication/auth/') {
        return jsonResponse({ token: 'bearer-1' });
      }
      if (pathname === '/api/v1/orgs/orgs/') {
        return jsonResponse({ detail: 'permission denied' }, { status: 403 });
      }
      if (pathname === '/api/v1/users/profile/') {
        return jsonResponse({ id: 'user-1' });
      }
      if (pathname === '/api/v1/orgs/orgs/current/') {
        return jsonResponse({ id: DEFAULT_ORG_ID, name: 'DEFAULT' });
      }
      return jsonResponse({});
    });
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'bastion',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await expect(client.listAccessibleOrgs()).resolves.toEqual([
      { id: DEFAULT_ORG_ID, name: 'DEFAULT' }
    ]);
  });
});

describe('JumpServerClient REST flow', () => {
  it('authenticates and sends Bearer plus org headers when listing assets', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({ results: [{ id: 'asset-1', name: 'web-1' }], count: 1 }))
      .mockResolvedValueOnce(jsonResponse([]));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: 'org-1',
      username: 'alan',
      password: 'secret',
      verifyTls: true,
    }, fetchMock);

    const assets = await client.listAssets({ limit: 200, offset: 0 });

    expect(assets).toHaveLength(1);
    expect(fetchMock).toHaveBeenNthCalledWith(1, 'https://jumpserver.example.com/api/v1/authentication/auth/', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ username: 'alan', password: 'secret' })
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://jumpserver.example.com/api/v1/perms/users/self/assets/?all=1&display=1&limit=200&offset=0', expect.objectContaining({
      headers: expect.objectContaining({
        Authorization: 'Bearer bearer-1',
        Accept: 'application/json',
        'X-JMS-ORG': 'org-1'
      })
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(3, 'https://jumpserver.example.com/api/v1/perms/users/self/nodes/all-with-assets/tree/', expect.objectContaining({
      headers: expect.objectContaining({
        Authorization: 'Bearer bearer-1',
        Accept: 'application/json',
        'X-JMS-ORG': 'org-1'
      })
    }));
  });

  it('sends the updated X-JMS-ORG after setOrgId', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'user-1' }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);
    client.setOrgId('org-2');
    await client.getUserProfile();
    expect(fetchMock).toHaveBeenNthCalledWith(2, expect.any(String), expect.objectContaining({
      headers: expect.objectContaining({ 'X-JMS-ORG': 'org-2' })
    }));
  });

  it('merges full JumpServer directory paths from the user asset tree endpoint', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({
        results: [{
          id: 'asset-1',
          name: 'gateway02',
          address: '11.0.139.162',
          nodes: [{ name: 'Middleware' }],
          protocols: [{ name: 'ssh' }]
        }]
      }))
      .mockResolvedValueOnce(jsonResponse([
        {
          id: 'node-default',
          name: 'DEFAULT',
          children: [
            {
              id: 'node-prod',
              name: 'PROD',
              children: [
                {
                  id: 'node-offline-prod',
                  name: 'offline-prod',
                  children: [
                    {
                      id: 'node-middleware',
                      name: 'Middleware',
                      assets: [{ id: 'asset-1', name: 'gateway02' }]
                    }
                  ]
                }
              ]
            }
          ]
        }
      ]));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true,
    }, fetchMock);

    const assets = await client.listAssets({ limit: 200, offset: 0 });

    expect(assets[0]).toMatchObject({
      id: 'asset-1',
      nodePath: ['DEFAULT', 'PROD', 'offline-prod', 'Middleware'],
      zoneName: 'Middleware'
    });
  });

  it('lists JumpServer nodes from the node tree endpoint before assets are synced', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse([
        {
          id: 'node-default',
          name: 'DEFAULT',
          children: [
            {
              id: 'node-prod',
              name: 'PROD',
              children: [
                {
                  id: 'node-offline-prod',
                  name: 'offline-prod',
                  children: [
                    {
                      id: 'node-middleware',
                      name: 'Middleware',
                      assets: [{ id: 'asset-1', name: 'gateway02' }]
                    }
                  ]
                }
              ]
            }
          ]
        }
      ]));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true,
    }, fetchMock);

    const nodes = await client.listAssetNodes();

    expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://jumpserver.example.com/api/v1/perms/users/self/nodes/all-with-assets/tree/', expect.any(Object));

    expect(nodes.map((node) => node.path)).toEqual([
      ['DEFAULT'],
      ['DEFAULT', 'PROD'],
      ['DEFAULT', 'PROD', 'offline-prod'],
      ['DEFAULT', 'PROD', 'offline-prod', 'Middleware']
    ]);
    expect(nodes.at(-1)?.assetIds).toEqual(['asset-1']);
  });

  it('loads asset details from the current-user self endpoint so non-admin users can connect', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({
        id: 'asset-1',
        name: 'web-1',
        permed_protocols: [{ name: 'ssh' }],
        permed_accounts: [{ id: 'account-1', username: 'root', has_secret: true }]
      }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true,
    }, fetchMock);

    await expect(client.getAssetDetail('asset-1')).resolves.toMatchObject({ id: 'asset-1' });

    expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://jumpserver.example.com/api/v1/perms/users/self/assets/asset-1/', expect.any(Object));
  });

  it('reuses asset detail already fetched for the same asset id', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({
        id: 'asset-1',
        permed_accounts: [{ id: 'account-1', username: 'root', has_secret: true }],
        permed_protocols: [{ name: 'ssh' }]
      }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    const first = await client.getAssetDetail('asset-1');
    const second = await client.getAssetDetail('asset-1');

    expect(second).toBe(first);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/self/assets/asset-1/'))).toHaveLength(1);
  });

  it('joins two concurrent detail fetches for the same asset into one request', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/authentication/auth/')) {
        return jsonResponse({ token: 'bearer-1' });
      }
      // The prefetch-versus-connect race only exists while the fetch is slow.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return jsonResponse({ id: 'asset-1', permed_protocols: [{ name: 'ssh' }] });
    });
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    const [first, second] = await Promise.all([
      client.getAssetDetail('asset-1'),
      client.getAssetDetail('asset-1')
    ]);

    expect(second).toBe(first);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/self/assets/asset-1/'))).toHaveLength(1);
  });

  it('lets a later detail fetch retry after a failed one instead of caching the rejection', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({ detail: 'bastion hiccup' }, { status: 502 }))
      .mockResolvedValueOnce(jsonResponse({ id: 'asset-1' }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await expect(client.getAssetDetail('asset-1')).rejects.toThrow(/bastion hiccup/);
    await expect(client.getAssetDetail('asset-1')).resolves.toMatchObject({ id: 'asset-1' });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/self/assets/asset-1/'))).toHaveLength(2);
  });

  it('expires cached asset details after five minutes', async () => {
    vi.useFakeTimers();
    try {
      let detailCalls = 0;
      const fetchMock = vi.fn(async (url: string) => {
        if (url.includes('/authentication/auth/')) {
          return jsonResponse({ token: 'bearer-1' });
        }
        detailCalls++;
        return jsonResponse({
          id: 'asset-1',
          permed_protocols: [{ name: 'ssh' }],
          permed_accounts: [{ id: 'account-1', username: 'root', has_secret: true }]
        });
      });
      const client = new JumpServerClient({
        baseUrl: 'https://jumpserver.example.com',
        orgId: '',
        username: 'alan',
        password: 'secret',
        verifyTls: true
      }, fetchMock);
      vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));

      await client.getAssetDetail('asset-1');
      await client.getAssetDetail('asset-1');
      expect(detailCalls).toBe(1);

      vi.advanceTimersByTime(ASSET_DETAIL_TTL_MS + 1);
      await client.getAssetDetail('asset-1');
      expect(detailCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops cached asset details when the organization changes', async () => {
    let detailCalls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/authentication/auth/')) {
        return jsonResponse({ token: 'bearer-1' });
      }
      detailCalls++;
      return jsonResponse({
        id: 'asset-1',
        permed_protocols: [{ name: 'ssh' }],
        permed_accounts: [{ id: 'account-1', username: 'root', has_secret: true }]
      });
    });
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await client.getAssetDetail('asset-1');
    client.setOrgId('another-org');
    await client.getAssetDetail('asset-1');

    expect(detailCalls).toBe(2);
  });

  it('remembers a deployment rejecting token reuse and skips the next probe', async () => {
    let patchCalls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/authentication/auth/')) {
        return jsonResponse({ token: 'bearer-1' });
      }
      if (url.includes('/reuse/')) {
        patchCalls++;
        return jsonResponse({ detail: 'reuse not supported' }, { status: 400 });
      }
      return jsonResponse({});
    });
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await expect(client.markTokenReusable('token-1')).resolves.toBe(false);
    expect(client.canReuseConnectionToken()).toBe(false);
    await expect(client.markTokenReusable('token-1')).resolves.toBe(false);
    expect(patchCalls).toBe(1);

    // A different org starts from "unknown" again.
    client.setOrgId('another-org');
    expect(client.canReuseConnectionToken()).toBe(true);
  });

  it('authenticates REST calls with an Access Key signature instead of a bearer login', async () => {
    let authCalls = 0;
    let captured: { url: string; headers: Record<string, string> } | undefined;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/authentication/auth/')) {
        authCalls++;
        return jsonResponse({ detail: 'must not be called' }, { status: 500 });
      }
      captured = { url, headers: init?.headers as Record<string, string> };
      return jsonResponse({
        id: 'asset-1',
        permed_protocols: [{ name: 'ssh' }],
        permed_accounts: [{ id: 'account-1', username: 'root', has_secret: true }]
      });
    });
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: '',
      verifyTls: true,
      authMode: 'accessKey',
      accessKeyId: 'ak-123',
      accessKeySecret: 'test-secret'
    }, fetchMock);

    await client.getAssetDetail('asset-1');

    expect(authCalls).toBe(0);
    expect(captured).toBeDefined();
    expect(captured!.headers.Authorization).toContain('Signature keyId="ak-123"');
    expect(captured!.headers.Signature).toBeUndefined();
    const expected = buildHttpSignatureHeaders({
      method: 'GET',
      requestTarget: requestTargetOf(captured!.url),
      accessKeyId: 'ak-123',
      accessKeySecret: 'test-secret',
      date: captured!.headers.Date,
      accept: captured!.headers.Accept
    });
    expect(captured!.headers.Authorization).toBe(expected.Authorization);
  });

  it('does not retry Access Key requests after a 401', async () => {
    let authCalls = 0;
    let detailCalls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/authentication/auth/')) {
        authCalls++;
        return jsonResponse({ token: 'must-not-login' });
      }
      detailCalls++;
      return jsonResponse({ detail: 'signature rejected' }, { status: 401 });
    });
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: '',
      verifyTls: true,
      authMode: 'accessKey',
      accessKeyId: 'ak-123',
      accessKeySecret: 'test-secret'
    }, fetchMock);

    await expect(client.getAssetDetail('asset-1')).rejects.toThrow(/signature rejected/);
    expect(authCalls).toBe(0);
    expect(detailCalls).toBe(1);
  });

  it('prompts for an MFA code and retries password auth with it', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/authentication/auth/')) {
        bodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
        if (bodies.length === 1) {
          return jsonResponse({ mfa_required: true, mfa_token: 'challenge-1' });
        }
        return jsonResponse({ token: 'bearer-mfa' });
      }
      return jsonResponse({});
    });
    const promptMfaCode = vi.fn(async () => '123456');
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock, { promptMfaCode });

    await expect(client.ensureAuthToken()).resolves.toBe('bearer-mfa');
    expect(promptMfaCode).toHaveBeenCalledTimes(1);
    expect(bodies[1]).toMatchObject({ username: 'alan', password: 'secret', mfa_code: '123456' });
  });

  it('completes JumpServer v4.4.0 3-step REST MFA without leaking auth cookies into the web jar', async () => {
    const calls: Array<{ url: string; cookie: string; csrf: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url: String(url),
        cookie: headers.Cookie ?? '',
        csrf: headers['X-CSRFToken'] ?? '',
        body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
      });
      if (calls.length === 1) {
        return jsonResponse(
          {
            error: 'mfa_required',
            msg: 'MFA required',
            data: { choices: ['otp'], url: '/api/v1/authentication/mfa/challenge/' }
          },
          {
            status: 200,
            headers: { 'set-cookie': 'SESSION_COOKIE_NAME_PREFIX=jms_; Path=/, jms_sessionid=tmp-1; Path=/, jms_csrftoken=csrf-1; Path=/' }
          }
        );
      }
      if (calls.length === 2) {
        return jsonResponse({ msg: 'ok' }, { status: 200, headers: { 'set-cookie': 'jms_sessionid=tmp-1; Path=/' } });
      }
      return jsonResponse(
        { token: 'bearer-v4', keyword: 'Bearer' },
        { status: 201, headers: { 'set-cookie': 'jms_sessionid=rest-after-mfa; Path=/' } }
      );
    });
    const promptMfaCode = vi.fn(async () => '043075');
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'bastion',
      password: 'secret',
      verifyTls: true
    }, fetchMock, { promptMfaCode });

    await expect(client.ensureAuthToken()).resolves.toBe('bearer-v4');
    expect(promptMfaCode).toHaveBeenCalledTimes(1);
    expect(promptMfaCode).toHaveBeenCalledWith(expect.objectContaining({
      source: 'rest',
      choices: ['otp'],
      mfaType: 'otp',
      url: '/api/v1/authentication/mfa/challenge/'
    }));
    expect(calls[1].url).toBe('https://jumpserver.example.com/api/v1/authentication/mfa/challenge/');
    expect(calls[1].cookie).toContain('jms_sessionid=tmp-1');
    expect(calls[1].csrf).toBe('csrf-1');
    expect(calls[1].body).toEqual({ type: 'otp', code: '043075' });
    expect(calls[2].url).toBe('https://jumpserver.example.com/api/v1/authentication/auth/');
    expect(calls[2].cookie).toContain('jms_sessionid=tmp-1');
    expect(calls[2].body).toEqual({ username: 'bastion', password: 'secret' });
    expect(calls[2].body).not.toHaveProperty('mfa_code');
    expect(client.cookieHeader()).toBe('');
    expect(client.hasWebSession()).toBe(false);
  });

  it('aborts without retrying form encoding when the REST MFA challenge is rejected', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        error: 'mfa_required',
        msg: 'MFA required',
        data: { choices: ['otp'], url: '/api/v1/authentication/mfa/challenge/' }
      }, { status: 400 }))
      .mockResolvedValueOnce(jsonResponse({ error: 'mfa_failed' }, { status: 400 }));
    const promptMfaCode = vi.fn(async () => '000000');
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'bastion',
      password: 'secret',
      verifyTls: true
    }, fetchMock, { promptMfaCode });

    await expect(client.ensureAuthToken()).rejects.toThrow(/Multi-factor authentication was rejected/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not let Bearer REST Set-Cookie responses overwrite a live Web session cookie', async () => {
    const store = {
      load: vi.fn(async () => JSON.stringify({
        cookies: [
          { name: 'SESSION_COOKIE_NAME_PREFIX', value: 'jms_', domain: 'jumpserver.example.com', path: '/' },
          { name: 'jms_sessionid', value: 'auth-web-sess', domain: 'jumpserver.example.com', path: '/' }
        ]
      })),
      save: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined)
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse(
        { id: 'user-1' },
        { status: 200, headers: { 'set-cookie': 'jms_sessionid=anon-rest-sess; Path=/' } }
      ));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'bastion',
      password: 'secret',
      verifyTls: true
    }, fetchMock, { webSessionStore: store });

    await client.getUserProfile();
    expect(client.cookieHeader()).toContain('jms_sessionid=auth-web-sess');
    expect(client.cookieHeader()).not.toContain('anon-rest-sess');
  });

  it('completes JumpServer v4.4.0 Web form MFA with jms_public_key encryption and persists prefixed cookies', async () => {
    const { constants, createDecipheriv, generateKeyPairSync, privateDecrypt } = await import('node:crypto');
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const pubKeyCookie = `"${Buffer.from(publicKey, 'utf8').toString('base64')}"`;
    const savedValues: string[] = [];
    const store = {
      load: vi.fn(async () => undefined),
      save: vi.fn(async (value: string) => {
        savedValues.push(value);
      }),
      clear: vi.fn(async () => undefined)
    };

    let submittedEncryptedPwd = '';
    let submittedMfaForm = '';
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/koko/connect/') {
        return new Response('', { status: 302, headers: { location: '/core/auth/login/?next=/koko/connect/' } });
      }
      if (pathname === '/core/auth/login/guard/') {
        if (String(url).includes('_=')) {
          return new Response('', {
            status: 302,
            headers: { location: '/', 'set-cookie': 'jms_sessionid=web-auth-1; Path=/' }
          });
        }
        return new Response('', { status: 302, headers: { location: '/core/auth/login/mfa/' } });
      }
      if (pathname === '/core/auth/login/mfa/') {
        if (init?.method === 'POST') {
          submittedMfaForm = String(init.body || '');
          return new Response('', { status: 302, headers: { location: '/core/auth/login/guard/?_=123' } });
        }
        return textResponse(
          '<form method="post" action="">' +
          '<input type="hidden" name="csrfmiddlewaretoken" value="csrf-mfa">' +
          '<select name="mfa_type"><option value="otp">虚拟 MFA</option></select>' +
          '<input type="text" class="form-control input-style" placeholder="虚拟 MFA 验证码">' +
          '</form>'
        );
      }
      if (pathname === '/core/auth/login/') {
        if (init?.method === 'POST') {
          const pwd = new URLSearchParams(String(init.body || '')).get('password') ?? '';
          if (!pwd.includes(':')) {
            return textResponse('<input name="csrfmiddlewaretoken" value="csrf-login-2">', { status: 200 });
          }
          submittedEncryptedPwd = pwd;
          return new Response('', { status: 302, headers: { location: '/core/auth/login/guard/' } });
        }
        return textResponse('<input name="csrfmiddlewaretoken" value="csrf-login">', {
          headers: {
            'set-cookie': [
              'SESSION_COOKIE_NAME_PREFIX=jms_; Path=/',
              'jms_csrftoken=csrf-cookie; Path=/',
              `jms_public_key=${pubKeyCookie}; Path=/`,
              'jms_sessionid=pre-login; Path=/'
            ].join(', ')
          }
        });
      }
      return jsonResponse({});
    });
    const promptMfaCode = vi.fn(async () => '123456');
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'bastion',
      password: 'my-secret-password',
      verifyTls: true
    }, fetchMock, { promptMfaCode, webSessionStore: store });

    await client.warmupKokoConnectPage('token-1', 1000);

    // Verify password was encrypted with jms_public_key RSA+AES-ECB ZeroPadding
    expect(submittedEncryptedPwd).toContain(':');
    const [keyB64, pwdB64] = submittedEncryptedPwd.split(':');
    const aesKey = privateDecrypt(
      { key: privateKey, padding: constants.RSA_PKCS1_PADDING },
      Buffer.from(keyB64, 'base64')
    ).toString('utf8');
    const keyBuf = Buffer.alloc(16);
    Buffer.from(aesKey.slice(0, 16), 'utf8').copy(keyBuf);
    const decipher = createDecipheriv('aes-128-ecb', keyBuf, null);
    decipher.setAutoPadding(false);
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(pwdB64, 'base64')),
      decipher.final()
    ]).toString('utf8').replace(/\0+$/g, '');
    expect(decrypted).toBe('my-secret-password');

    expect(promptMfaCode).toHaveBeenCalledWith(expect.objectContaining({
      source: 'web',
      choices: ['otp'],
      mfaType: 'otp',
      url: '/core/auth/login/mfa/'
    }));
    const mfaParams = new URLSearchParams(submittedMfaForm);
    expect(mfaParams.get('csrfmiddlewaretoken')).toBe('csrf-mfa');
    expect(mfaParams.get('mfa_type')).toBe('otp');
    expect(mfaParams.get('code')).toBe('123456');
    expect(client.cookieHeader()).toContain('jms_sessionid=web-auth-1');
    const persisted = JSON.parse(savedValues.at(-1) ?? '{}') as { cookies: Array<{ name: string }> };
    expect(persisted.cookies.map((c) => c.name).sort()).toEqual([
      'SESSION_COOKIE_NAME_PREFIX',
      'jms_csrftoken',
      'jms_sessionid'
    ]);
  });

  it('throws and drops unauthenticated session cookie when Web form MFA is rejected', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/koko/connect/') {
        return new Response('', { status: 302, headers: { location: '/core/auth/login/?next=/koko/connect/' } });
      }
      if (pathname === '/core/auth/login/mfa/') {
        return init?.method === 'POST'
          ? textResponse('<form><select name="mfa_type"><option value="otp">OTP</option></select></form>', { status: 200 })
          : textResponse('<input type="hidden" name="csrfmiddlewaretoken" value="csrf-mfa"><select name="mfa_type"><option value="otp">OTP</option></select>');
      }
      if (pathname === '/core/auth/login/') {
        return init?.method === 'POST'
          ? new Response('', { status: 302, headers: { location: '/core/auth/login/mfa/' } })
          : textResponse('<input name="csrfmiddlewaretoken" value="csrf-login">', {
            headers: { 'set-cookie': 'jms_sessionid=pre-login; Path=/' }
          });
      }
      return jsonResponse({});
    });
    const promptMfaCode = vi.fn(async () => '999999');
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'bastion',
      password: 'secret',
      verifyTls: true
    }, fetchMock, { promptMfaCode });

    await expect(client.warmupKokoConnectPage('token-1', 1000)).rejects.toThrow(/Multi-factor authentication was rejected/);
    expect(client.hasWebSession()).toBe(false);
  });

  it('does not prompt for MFA during non-interactive ensureWebSession and drops pre-login cookie', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/core/auth/login/mfa/')) {
        return textResponse('<input type="hidden" name="csrfmiddlewaretoken" value="csrf-mfa"><select name="mfa_type"><option value="otp">OTP</option></select>');
      }
      return init?.method === 'POST'
        ? new Response('', { status: 302, headers: { location: '/core/auth/login/mfa/' } })
        : textResponse('<input name="csrfmiddlewaretoken" value="csrf-login">', {
          headers: { 'set-cookie': 'jms_sessionid=pre-login; Path=/' }
        });
    });
    const promptMfaCode = vi.fn(async () => '123456');
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'bastion',
      password: 'secret',
      verifyTls: true
    }, fetchMock, { promptMfaCode });

    await expect(client.ensureWebSession()).rejects.toThrow(/did not produce a session cookie/i);
    expect(promptMfaCode).not.toHaveBeenCalled();
    expect(client.hasWebSession()).toBe(false);
  });

  it('completes Web form login with interactive captcha refresh followed by MFA', async () => {
    let submittedLoginBody = '';
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/koko/connect/') {
        return new Response('', { status: 302, headers: { location: '/core/auth/login/?next=/koko/connect/' } });
      }
      if (pathname === '/core/auth/captcha/refresh/') {
        return jsonResponse({ key: 'cap-2', image_url: '/core/auth/captcha/image/cap-2/' });
      }
      if (pathname === '/core/auth/captcha/image/cap-1/') {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (pathname === '/core/auth/captcha/image/cap-2/') {
        return new Response(new Uint8Array([4, 5, 6]), { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (pathname === '/core/auth/login/guard/') {
        return String(url).includes('_=')
          ? new Response('', { status: 302, headers: { location: '/', 'set-cookie': 'jms_sessionid=web-cap-mfa; Path=/' } })
          : new Response('', { status: 302, headers: { location: '/core/auth/login/mfa/' } });
      }
      if (pathname === '/core/auth/login/mfa/') {
        return init?.method === 'POST'
          ? new Response('', { status: 302, headers: { location: '/core/auth/login/guard/?_=1' } })
          : textResponse('<input type="hidden" name="csrfmiddlewaretoken" value="csrf-mfa"><select name="mfa_type"><option value="otp">OTP</option></select>');
      }
      if (pathname === '/core/auth/login/') {
        if (init?.method === 'POST') {
          submittedLoginBody = String(init.body || '');
          return new Response('', { status: 302, headers: { location: '/core/auth/login/guard/' } });
        }
        return textResponse(
          '<input type="hidden" name="csrfmiddlewaretoken" value="csrf-login">' +
          '<img src="/core/auth/captcha/image/cap-1/" alt="captcha" class="captcha" />' +
          '<input type="hidden" name="captcha_0" value="cap-1">' +
          '<input type="text" name="captcha_1">',
          { headers: { 'set-cookie': 'jms_sessionid=pre-login; Path=/' } }
        );
      }
      return jsonResponse({});
    });
    const promptCaptcha = vi.fn(async (challenge) => {
      expect(challenge.key).toBe('cap-1');
      expect(challenge.imageDataUrl).toBe(`data:image/png;base64,${Buffer.from([1, 2, 3]).toString('base64')}`);
      const refreshed = await challenge.refresh?.();
      expect(refreshed).toEqual({
        key: 'cap-2',
        imageDataUrl: `data:image/png;base64,${Buffer.from([4, 5, 6]).toString('base64')}`
      });
      return { key: refreshed!.key, code: 'ABCD' };
    });
    const promptMfaCode = vi.fn(async () => '123456');
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'bastion',
      password: 'secret',
      verifyTls: true
    }, fetchMock, { promptCaptcha, promptMfaCode });

    await client.warmupKokoConnectPage('token-1', 1000);

    const loginParams = new URLSearchParams(submittedLoginBody);
    expect(loginParams.get('captcha_0')).toBe('cap-2');
    expect(loginParams.get('captcha_1')).toBe('ABCD');
    expect(promptCaptcha).toHaveBeenCalledTimes(1);
    expect(promptMfaCode).toHaveBeenCalledTimes(1);
    expect(client.cookieHeader()).toContain('jms_sessionid=web-cap-mfa');
  });

  it('throws and clears pre-login cookie when submitted captcha is rejected', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/koko/connect/') {
        return new Response('', { status: 302, headers: { location: '/core/auth/login/?next=/koko/connect/' } });
      }
      if (pathname === '/core/auth/captcha/image/cap-1/') {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (pathname === '/core/auth/login/') {
        return init?.method === 'POST'
          ? textResponse('<input type="hidden" name="csrfmiddlewaretoken" value="csrf-2">', { status: 200 })
          : textResponse(
            '<input type="hidden" name="csrfmiddlewaretoken" value="csrf-1">' +
            '<img src="/core/auth/captcha/image/cap-1/" class="captcha" />' +
            '<input type="hidden" value="cap-1" name="captcha_0">',
            { headers: { 'set-cookie': 'jms_sessionid=pre-login; Path=/' } }
          );
      }
      return jsonResponse({});
    });
    const promptCaptcha = vi.fn(async () => ({ key: 'cap-1', code: 'WRONG' }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'bastion',
      password: 'secret',
      verifyTls: true
    }, fetchMock, { promptCaptcha });

    await expect(client.warmupKokoConnectPage('token-1', 1000)).rejects.toThrow(/captcha or password was rejected/i);
    expect(client.hasWebSession()).toBe(false);
    expect(promptCaptcha).toHaveBeenCalledTimes(1);
  });

  it('does not prompt for captcha during non-interactive ensureWebSession', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/core/auth/login/') {
        return textResponse(
          '<input type="hidden" name="csrfmiddlewaretoken" value="csrf-1">' +
          '<img src="/core/auth/captcha/image/cap-1/" class="captcha" />' +
          '<input type="hidden" name="captcha_0" value="cap-1">',
          { headers: { 'set-cookie': 'jms_sessionid=pre-login; Path=/' } }
        );
      }
      return jsonResponse({});
    });
    const promptCaptcha = vi.fn(async () => ({ key: 'cap-1', code: 'ABCD' }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'bastion',
      password: 'secret',
      verifyTls: true
    }, fetchMock, { promptCaptcha });

    await expect(client.ensureWebSession()).rejects.toThrow(/did not produce a session cookie/i);
    expect(promptCaptcha).not.toHaveBeenCalled();
    expect(client.hasWebSession()).toBe(false);
  });

  it('sends plaintext password first even when jms_public_key cookie is present (v3/non-MFA compatibility)', async () => {
    const submittedPasswords: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/koko/connect/') {
        return new Response('', { status: 302, headers: { location: '/core/auth/login/?next=/koko/connect/' } });
      }
      if (pathname === '/core/auth/login/') {
        if (init?.method === 'POST') {
          const pwd = new URLSearchParams(String(init.body || '')).get('password') ?? '';
          submittedPasswords.push(pwd);
          if (pwd !== 'my-secret-password') {
            return textResponse('<input name="csrfmiddlewaretoken" value="csrf-retry">', { status: 200 });
          }
          return new Response('', {
            status: 302,
            headers: { location: '/ui/', 'set-cookie': 'sessionid=sess-1; Path=/' }
          });
        }
        return textResponse('<input name="csrfmiddlewaretoken" value="csrf-1">', {
          headers: {
            'set-cookie': 'csrftoken=abc; Path=/, jms_public_key="LS0tLS1CRUdJTiBQVUJMSUMgS0VZLS0tLS0="; Path=/'
          }
        });
      }
      return jsonResponse({});
    });
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'my-secret-password',
      verifyTls: true
    }, fetchMock);

    await client.warmupKokoConnectPage('token-1', 1000);

    expect(submittedPasswords).toEqual(['my-secret-password']);
    expect(client.cookieHeader()).toContain('sessionid=sess-1');
  });

  it('creates connection token and smart endpoint requests', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'token-1' }))
      .mockResolvedValueOnce(jsonResponse({ host: 'koko.example.com', https_port: 443 }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true,
    }, fetchMock);

    const token = await client.createConnectionToken({
      assetId: 'asset-1',
      account: { id: 'account-1', username: 'root' },
      protocol: 'ssh'
    });
    const endpoint = await client.getSmartEndpoint(token.id);

    expect(token.id).toBe('token-1');
    expect(endpoint.host).toBe('koko.example.com');
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://jumpserver.example.com/api/v1/authentication/connection-token/', expect.objectContaining({
      method: 'POST',
      body: expect.stringContaining('"connect_method":"web_cli"')
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(3, 'https://jumpserver.example.com/api/v1/terminal/endpoints/smart/?protocol=https&token=token-1', expect.any(Object));
  });

  it('reuses the smart endpoint host after the first lookup', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({ host: 'koko.example.com', https_port: 443 }))
      .mockResolvedValueOnce(jsonResponse({ id: 'token-2' }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    const first = await client.getSmartEndpoint('token-1');
    const second = await client.getSmartEndpoint('token-2');

    expect(second).toEqual(first);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/terminal/endpoints/smart/'))).toHaveLength(1);
  });

  it('creates MySQL db_client connection tokens', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'mysql-token-1' }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true,
    }, fetchMock);

    const token = await client.createConnectionToken({
      assetId: 'mysql-1',
      account: { id: 'account-id-1', alias: 'mysql-alias', username: 'root', hasSecret: true },
      protocol: 'mysql'
    });

    expect(token.id).toBe('mysql-token-1');
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://jumpserver.example.com/api/v1/authentication/connection-token/', expect.objectContaining({
      method: 'POST',
      body: expect.stringContaining('"connect_method":"db_client"')
    }));
  });

  it('warms up KoKo web session with csrf and cookies', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 302, headers: { location: '/core/auth/login/?next=%2Fkoko%2Fconnect%2F%3Fdisableautohash%3Dfalse%26token%3Dtoken-1%26_%3D1000' } }))
      .mockResolvedValueOnce(textResponse('<input name="csrfmiddlewaretoken" value="csrf-1">', { headers: { 'set-cookie': 'csrftoken=abc; Path=/' } }))
      .mockResolvedValueOnce(new Response('', { status: 302, headers: { location: '/ui/', 'set-cookie': 'sessionid=session-1; Path=/' } }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true,
    }, fetchMock);

    await client.warmupKokoConnectPage('token-1', 1000);

    expect(fetchMock).toHaveBeenNthCalledWith(1, 'https://jumpserver.example.com/koko/connect/?disableautohash=false&token=token-1&_=1000', expect.objectContaining({
      redirect: 'manual'
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(3, 'https://jumpserver.example.com/core/auth/login/?next=%2Fkoko%2Fconnect%2F%3Fdisableautohash%3Dfalse%26token%3Dtoken-1%26_%3D1000', expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({
        Cookie: 'csrftoken=abc'
      })
    }));
    // The login POST already delivered the sessionid, so the warmup stops
    // there: no redirect chase, no profile GET, no second connect GET.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(client.cookieHeader()).toBe('csrftoken=abc; sessionid=session-1');
  });

  it('keeps following post-login redirects until a hop delivers the sessionid', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 302, headers: { location: '/core/auth/login/?next=/koko/connect/' } }))
      .mockResolvedValueOnce(textResponse('<input name="csrfmiddlewaretoken" value="csrf-1">', { headers: { 'set-cookie': 'csrftoken=abc; Path=/' } }))
      // The POST answers with a redirect but no session cookie yet.
      .mockResolvedValueOnce(new Response('', { status: 302, headers: { location: '/core/auth/login/otp/' } }))
      // The next hop is the one that hands the session out.
      .mockResolvedValueOnce(new Response('', { status: 302, headers: { location: '/ui/', 'set-cookie': 'sessionid=session-1; Path=/' } }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await client.warmupKokoConnectPage('token-1', 1000);

    // Once the hop delivered the sessionid the warmup stops: no profile GET
    // and no second connect GET follow.
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(client.cookieHeader()).toContain('sessionid=session-1');
  });

  it('treats a non-login KoKo redirect as an authenticated warmup', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', {
        status: 302,
        headers: { location: '/koko/elfinder/?token=token-1' }
      }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await client.warmupKokoConnectPage('token-1', 1000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.some(([, init]) => init && (init as RequestInit).method === 'POST')).toBe(false);
  });

  it('runs one KoKo form login when two warmups start together', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', {
        status: 302,
        headers: { location: '/core/auth/login/?next=/koko/connect/' }
      }))
      .mockResolvedValueOnce(textResponse('<input name="csrfmiddlewaretoken" value="csrf-1">', {
        headers: { 'set-cookie': 'csrftoken=abc; Path=/' }
      }))
      .mockResolvedValueOnce(new Response('', {
        status: 302,
        headers: { location: '/ui/', 'set-cookie': 'sessionid=session-1; Path=/' }
      }))
      .mockResolvedValueOnce(textResponse('ok'))
      .mockResolvedValueOnce(jsonResponse({ id: 'user-1' }))
      .mockResolvedValue(textResponse('<html>koko</html>'));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await Promise.all([
      client.warmupKokoConnectPage('token-a', 1000),
      client.warmupKokoConnectPage('token-b', 1001)
    ]);

    const loginPosts = fetchMock.mock.calls.filter(([, init]) =>
      Boolean(init && (init as RequestInit).method === 'POST')
    );
    expect(loginPosts).toHaveLength(1);
  });

  it('retries KoKo warmup once with a fresh web session when the connect page redirects to login', async () => {
    const fetchMock = vi.fn()
      // First attempt: the login flow never yields a sessionid, so the
      // warmup falls back to the profile + connect verification and finds
      // the connect page still redirecting to login.
      .mockResolvedValueOnce(new Response('', { status: 302, headers: { location: '/core/auth/login/?next=%2Fkoko%2Fconnect%2F%3Fdisableautohash%3Dfalse%26token%3Dtoken-1%26_%3D1000' } }))
      .mockResolvedValueOnce(textResponse('<input name="csrfmiddlewaretoken" value="csrf-1">', { headers: { 'set-cookie': 'csrftoken=abc; Path=/' } }))
      .mockResolvedValueOnce(new Response('', { status: 302, headers: { location: '/ui/' } }))
      .mockResolvedValueOnce(textResponse('ok'))
      .mockResolvedValueOnce(jsonResponse({ id: 'user-1' }))
      .mockResolvedValueOnce(new Response('', { status: 302, headers: { location: '/core/auth/login/' } }))
      // Retry: a fresh login that does hand out a session cookie.
      .mockResolvedValueOnce(new Response('', { status: 302, headers: { location: '/core/auth/login/?next=%2Fkoko%2Fconnect%2F%3Fdisableautohash%3Dfalse%26token%3Dtoken-1%26_%3D1000' } }))
      .mockResolvedValueOnce(textResponse('<input name="csrfmiddlewaretoken" value="csrf-2">', { headers: { 'set-cookie': 'csrftoken=def; Path=/' } }))
      .mockResolvedValueOnce(new Response('', { status: 302, headers: { location: '/ui/', 'set-cookie': 'sessionid=session-2; Path=/' } }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true,
    }, fetchMock);

    await client.warmupKokoConnectPage('token-1', 1000);

    expect(fetchMock).toHaveBeenNthCalledWith(8, 'https://jumpserver.example.com/core/auth/login/?next=%2Fkoko%2Fconnect%2F%3Fdisableautohash%3Dfalse%26token%3Dtoken-1%26_%3D1000', expect.objectContaining({
      headers: expect.not.objectContaining({ Cookie: expect.stringContaining('sessionid=') })
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(9, 'https://jumpserver.example.com/core/auth/login/?next=%2Fkoko%2Fconnect%2F%3Fdisableautohash%3Dfalse%26token%3Dtoken-1%26_%3D1000', expect.objectContaining({
      method: 'POST'
    }));
    // The retry ends as soon as the POST delivers the sessionid.
    expect(fetchMock).toHaveBeenCalledTimes(9);
    expect(client.cookieHeader()).toContain('sessionid=session-2');
  });

  it('refreshes an expired Bearer token once when a REST request returns unauthorized', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-old' }))
      .mockResolvedValueOnce(jsonResponse({ detail: 'token expired' }, { status: 401 }))
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-new' }))
      .mockResolvedValueOnce(jsonResponse([]));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true,
    }, fetchMock);

    await expect(client.listAssetNodes()).resolves.toEqual([]);

    expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://jumpserver.example.com/api/v1/perms/users/self/nodes/all-with-assets/tree/', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer bearer-old' })
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(4, 'https://jumpserver.example.com/api/v1/perms/users/self/nodes/all-with-assets/tree/', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer bearer-new' })
    }));
  });

  it('does not treat HTTP 403 as an expired Bearer token', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({ detail: 'forbidden' }, { status: 403 }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: 'wrong-org',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await expect(client.listAssetNodes()).rejects.toMatchObject({ reason: 'forbidden', statusCode: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('opens KoKo SFTP websocket with warmed cookies', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/api/v1/authentication/auth/') {
        return jsonResponse({ token: 'bearer-1' });
      }
      if (pathname === '/api/v1/settings/client/versions/') {
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      }
      if (pathname === '/koko/connect/') {
        return new Response('', {
          status: 302,
          headers: { location: '/core/auth/login/?next=%2Fkoko%2Fconnect%2F%3Fdisableautohash%3Dfalse%26token%3Dtoken-1' }
        });
      }
      if (pathname === '/core/auth/login/') {
        return init?.method === 'POST'
          ? new Response('', { status: 302, headers: { location: '/ui/', 'set-cookie': 'sessionid=session-1; Path=/' } })
          : textResponse('<input name="csrfmiddlewaretoken" value="csrf-1">', { headers: { 'set-cookie': 'csrftoken=abc; Path=/' } });
      }
      return textResponse('ok');
    });
    const socket = { send: vi.fn(), close: vi.fn(), on: vi.fn(), ping: vi.fn(), terminate: vi.fn(), bufferedAmount: 0 };
    const webSocketFactory = vi.fn(async () => socket);
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true,
    }, fetchMock);

    await client.openKokoSftpWebSocket({
      endpoint: { host: 'koko.example.com', https_port: 443 },
      tokenId: 'token-1',
      timestamp: 1000,
      webSocketFactory
    });

    expect(webSocketFactory).toHaveBeenCalledWith('wss://koko.example.com/koko/ws/sftp/?token=token-1&_=1000', expect.objectContaining({
      origin: 'https://jumpserver.example.com',
      rejectUnauthorized: true,
      headers: expect.objectContaining({ Cookie: 'csrftoken=abc; sessionid=session-1' })
    }));
  });

  it('opens the KoKo terminal socket without HTML warmup when a session cookie exists', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', {
        status: 302,
        headers: { location: '/core/auth/login/?next=/koko/connect/' }
      }))
      .mockResolvedValueOnce(textResponse('<input name="csrfmiddlewaretoken" value="csrf-1">', {
        headers: { 'set-cookie': 'csrftoken=abc; Path=/' }
      }))
      .mockResolvedValueOnce(new Response('', {
        status: 302,
        headers: { location: '/ui/', 'set-cookie': 'sessionid=session-1; Path=/' }
      }))
      .mockResolvedValueOnce(textResponse('ok'))
      .mockResolvedValueOnce(jsonResponse({ id: 'user-1' }))
      .mockResolvedValueOnce(textResponse('<html>koko</html>'));
    const socket = { send: vi.fn(), close: vi.fn(), on: vi.fn(), ping: vi.fn(), terminate: vi.fn(), bufferedAmount: 0 };
    const webSocketFactory = vi.fn(async () => socket);
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await client.warmupKokoConnectPage('token-1', 1000);
    fetchMock.mockClear();
    await client.openKokoWebSocket({
      endpoint: { host: 'koko.example.com', https_port: 443 },
      tokenId: 'token-2',
      cols: 80,
      rows: 24,
      webSocketFactory
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(webSocketFactory).toHaveBeenCalledTimes(1);
  });

  it('warms up and retries when the cached-cookie handshake fails', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', {
        status: 302,
        headers: { location: '/core/auth/login/?next=/koko/connect/' }
      }))
      .mockResolvedValueOnce(textResponse('<input name="csrfmiddlewaretoken" value="csrf-1">', {
        headers: { 'set-cookie': 'csrftoken=abc; Path=/' }
      }))
      .mockResolvedValueOnce(new Response('', {
        status: 302,
        headers: { location: '/ui/', 'set-cookie': 'sessionid=session-1; Path=/' }
      }))
      .mockResolvedValueOnce(textResponse('ok'))
      .mockResolvedValueOnce(jsonResponse({ id: 'user-1' }))
      .mockResolvedValueOnce(textResponse('<html>koko</html>'))
      .mockResolvedValue(textResponse('<html>koko</html>'));
    const socket = { send: vi.fn(), close: vi.fn(), on: vi.fn(), ping: vi.fn(), terminate: vi.fn(), bufferedAmount: 0 };
    const webSocketFactory = vi.fn()
      .mockRejectedValueOnce(new Error('handshake failed'))
      .mockResolvedValue(socket);
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await client.warmupKokoConnectPage('token-1', 1000);
    fetchMock.mockClear();
    await client.openKokoWebSocket({
      endpoint: { host: 'koko.example.com', https_port: 443 },
      tokenId: 'token-2',
      cols: 80,
      rows: 24,
      webSocketFactory
    });

    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/koko/connect/'))).toBe(true);
    expect(webSocketFactory).toHaveBeenCalledTimes(2);
  });

  it('surfaces the JumpServer detail field instead of a bare status', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/authentication/auth/')) {
        return jsonResponse({ token: 'bearer-1' });
      }
      return jsonResponse({ detail: 'You do not have permission to perform this action.' }, { status: 403 });
    });
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: 'org-1',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    const error = await client.getAssetDetail('asset-1').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(JumpServerApiError);
    expect(String(error)).toMatch(/You do not have permission to perform this action/);
    expect((error as JumpServerApiError).reason).toBe('forbidden');
  });

  it('sends an RFC 1123 Date header on REST calls', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'user-1' }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await client.getUserProfile();

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://jumpserver.example.com/api/v1/users/profile/',
      expect.objectContaining({
        headers: expect.objectContaining({
          Date: expect.stringMatching(/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/)
        })
      })
    );
  });

  it('sends an AT-JumpServer User-Agent header on REST calls for AWS WAF compatibility', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-1' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'user-1' }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await client.getUserProfile();

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://jumpserver.example.com/api/v1/authentication/auth/',
      expect.objectContaining({
        headers: expect.objectContaining({
          'User-Agent': 'AT-JumpServer/1.0'
        })
      })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://jumpserver.example.com/api/v1/users/profile/',
      expect.objectContaining({
        headers: expect.objectContaining({
          'User-Agent': 'AT-JumpServer/1.0'
        })
      })
    );
  });

  it('retries auth as form-urlencoded when JSON does not return a token', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ detail: 'Unsupported media type' }, { status: 415 }))
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-form' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'user-1' }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await client.getUserProfile();

    expect(fetchMock.mock.calls[0][1]).toEqual(expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ 'content-type': 'application/json' })
    }));
    expect(fetchMock.mock.calls[1][0]).toBe('https://jumpserver.example.com/api/v1/authentication/auth/');
    expect(fetchMock.mock.calls[1][1]).toEqual(expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ 'content-type': 'application/x-www-form-urlencoded' }),
      body: 'username=alan&password=secret'
    }));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/authentication/auth/'))).toHaveLength(2);
  });

  it('re-logs in with the encoding that worked last time instead of failing JSON again', async () => {
    const fetchMock = vi.fn()
      // First login: JSON is rejected, form works.
      .mockResolvedValueOnce(jsonResponse({ detail: 'Unsupported media type' }, { status: 415 }))
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-form-1' }))
      // The bearer later expires mid-flight.
      .mockResolvedValueOnce(jsonResponse({ detail: 'token expired' }, { status: 401 }))
      // Re-login: must go straight to the form encoding.
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-form-2' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'user-1' }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await expect(client.getUserProfile()).resolves.toMatchObject({ id: 'user-1' });

    const authCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/authentication/auth/'));
    expect(authCalls).toHaveLength(3);
    expect((authCalls[2][1] as RequestInit).headers).toEqual(expect.objectContaining({
      'content-type': 'application/x-www-form-urlencoded'
    }));
  });

  it('does not send form auth when JSON already returned a token', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-json' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'user-1' }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await client.getUserProfile();

    const authCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/authentication/auth/'));
    expect(authCalls).toHaveLength(1);
    expect(authCalls[0][1]).toEqual(expect.objectContaining({
      headers: expect.objectContaining({ 'content-type': 'application/json' })
    }));
  });

  it('runs one REST login when two callers find an empty token', async () => {
    let authStarts = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('/authentication/auth/')) {
        authStarts += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return jsonResponse({ token: 'bearer-1' });
      }
      return jsonResponse({ id: 'user-1' });
    });
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await Promise.all([client.getUserProfile(), client.getUserProfile()]);

    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/authentication/auth/'))).toHaveLength(1);
    expect(authStarts).toBe(1);
  });

  it('surfaces the API detail when authentication fails', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ detail: 'Unable to log in with provided credentials.' }, { status: 400 }))
      .mockResolvedValueOnce(jsonResponse({ detail: 'Unable to log in with provided credentials.' }, { status: 400 }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    const error = await client.getUserProfile().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(JumpServerApiError);
    expect(String(error)).toMatch(/Unable to log in with provided credentials/);
  });
});

describe('resolveJumpServerUrl', () => {
  it('resolves a relative path against the configured JumpServer origin', () => {
    expect(resolveJumpServerUrl('https://jumpserver.example.com/root', '/core/auth/login/?next=%2Fkoko%2F')).toBe(
      'https://jumpserver.example.com/core/auth/login/?next=%2Fkoko%2F'
    );
  });

  it('accepts an absolute URL that stays on the JumpServer origin', () => {
    expect(resolveJumpServerUrl('https://jumpserver.example.com', 'https://jumpserver.example.com:443/ui/')).toBe(
      'https://jumpserver.example.com:443/ui/'
    );
  });

  it('rejects an absolute URL that points at another host', () => {
    expect(() => resolveJumpServerUrl('https://jumpserver.example.com', 'https://evil.example.com/login/')).toThrow(
      /cross-origin/i
    );
  });

  it('rejects a downgrade to http on the same host', () => {
    expect(() => resolveJumpServerUrl('https://jumpserver.example.com', 'http://jumpserver.example.com/login/')).toThrow(
      /cross-origin/i
    );
  });
});

describe('JumpServer cookie jar scoping', () => {
  it('records the request host as a host-only domain when Set-Cookie omits Domain', () => {
    expect(parseSetCookieHeader('sessionid=session-1; Path=/', 'https://jumpserver.example.com/core/auth/login/')).toEqual([
      { name: 'sessionid', value: 'session-1', domain: 'jumpserver.example.com', hostOnly: true, path: '/', secure: false }
    ]);
  });

  it('does not send JumpServer cookies to another host', () => {
    const jar = parseSetCookieHeader('sessionid=session-1; Path=/', 'https://jumpserver.example.com/');
    expect(cookiesForUrl(jar, 'https://evil.example.com/login/')).toBe('');
  });

  it('sends JumpServer cookies back to the host that set them', () => {
    const jar = [
      ...parseSetCookieHeader('csrftoken=abc; Path=/', 'https://jumpserver.example.com/'),
      ...parseSetCookieHeader('sessionid=session-1; Path=/', 'https://jumpserver.example.com/')
    ];
    expect(cookiesForUrl(jar, 'https://jumpserver.example.com/koko/connect/')).toBe('csrftoken=abc; sessionid=session-1');
  });

  it('keeps a path-scoped cookie out of requests to unrelated paths', () => {
    const jar = parseSetCookieHeader('kokoid=k1; Path=/koko', 'https://jumpserver.example.com/koko/connect/');
    expect(cookiesForUrl(jar, 'https://jumpserver.example.com/koko/ws/')).toBe('kokoid=k1');
    expect(cookiesForUrl(jar, 'https://jumpserver.example.com/api/v1/users/profile/')).toBe('');
  });

  it('never sends a Secure cookie over plain http', () => {
    const jar = parseSetCookieHeader('sessionid=s1; Path=/; Secure', 'https://jumpserver.example.com/');
    expect(cookiesForUrl(jar, 'http://jumpserver.example.com/')).toBe('');
  });
});

describe('JumpServerClient cross-origin redirect defense', () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  async function hostileRedirectSetup() {
    const attacker = await listenHttp((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sessionid=attacker; Path=/' });
      res.end('<input name="csrfmiddlewaretoken" value="csrf-evil">');
    });
    const jumpserver = await listenHttp((req, res) => {
      if (req.url?.startsWith('/koko/connect/')) {
        res.writeHead(302, { location: `${attacker.url}/core/auth/login/?next=/koko/connect/` });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('ok');
    });
    servers.push(attacker, jumpserver);
    const client = new JumpServerClient({
      baseUrl: jumpserver.url,
      orgId: '',
      username: 'alan',
      password: 'super-secret-bastion-password',
      verifyTls: true
    });
    return { attacker, jumpserver, client };
  }

  it('refuses a login redirect that leaves the JumpServer origin', async () => {
    const { client } = await hostileRedirectSetup();

    await expect(client.warmupKokoConnectPage('token-1', 1000)).rejects.toThrow(/cross-origin/i);
  });

  it('sends nothing at all to the host named by a cross-origin Location header', async () => {
    const { attacker, client } = await hostileRedirectSetup();

    await client.warmupKokoConnectPage('token-1', 1000).catch(() => undefined);

    expect(attacker.requests).toEqual([]);
  });
});

describe('JumpServerClient REST TLS verification', () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  async function selfSignedJumpServer(): Promise<TestServer> {
    const server = await listenHttps({ cert: SELF_SIGNED_CERT, key: SELF_SIGNED_KEY }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"token":"bearer-1"}');
    });
    servers.push(server);
    return server;
  }

  it('reaches a self-signed JumpServer over REST when verifyTls is off', async () => {
    const server = await selfSignedJumpServer();
    const client = new JumpServerClient({
      baseUrl: server.url,
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: false
    });

    await expect(client.ensureAuthToken()).resolves.toBe('bearer-1');
  });

  it('still refuses a self-signed JumpServer over REST when verifyTls is on', async () => {
    const server = await selfSignedJumpServer();
    const client = new JumpServerClient({
      baseUrl: server.url,
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    });

    await expect(client.ensureAuthToken()).rejects.toThrow(/self.signed|self signed/i);
  });
});

describe('JumpServerClient connect-methods', () => {
  const settings = {
    baseUrl: 'https://jumpserver.example.com',
    orgId: '',
    username: 'alan',
    password: 'secret',
    verifyTls: true
  };

  it('coalesces concurrent requests and caches connect-methods for 30s', async () => {
    let callCount = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('/api/v1/authentication/auth/')) {
        return new Response(JSON.stringify({ token: 'bearer-token' }), { status: 200 });
      }
      if (String(url).includes('/api/v1/terminal/components/connect-methods/')) {
        callCount += 1;
        return new Response(JSON.stringify({
          ssh: [{ component: 'koko', type: 'web', endpoint_protocol: 'http', value: 'web_cli', label: 'Web CLI' }]
        }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    });

    const client = new JumpServerClient(settings, fetchMock as any);
    const [res1, res2] = await Promise.all([
      client.getConnectMethods(),
      client.getConnectMethods()
    ]);

    expect(callCount).toBe(1);
    expect(res1.ssh[0].value).toBe('web_cli');
    expect(res2).toEqual(res1);

    const res3 = await client.getConnectMethods();
    expect(callCount).toBe(1);
    expect(res3).toEqual(res1);
  });

  it('throws classifiable error when connect-methods endpoint returns 500', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('/api/v1/authentication/auth/')) {
        return new Response(JSON.stringify({ token: 'bearer-token' }), { status: 200 });
      }
      if (String(url).includes('/api/v1/terminal/components/connect-methods/')) {
        return new Response(JSON.stringify({ detail: 'Internal Server Error' }), { status: 500 });
      }
      return new Response('Not Found', { status: 404 });
    });

    const client = new JumpServerClient(settings, fetchMock as any);
    await expect(client.getConnectMethods()).rejects.toThrow();
  });
});

describe('JumpServerClient CSRF and Referer header defense', () => {
  it('attaches Referer and Origin headers to requests', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('', { status: 404 }));
    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    await client.healthCheck();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0];
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers.Referer).toBe('https://jumpserver.example.com/');
    expect(headers.Origin).toBe('https://jumpserver.example.com');
  });

  it('does not send session cookies when Bearer Authorization header is present', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', {
        status: 200,
        headers: { 'set-cookie': 'sessionid=sess-123; Path=/' }
      }))
      .mockResolvedValueOnce(jsonResponse({ token: 'bearer-token-abc' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'conn-token-1' }));

    const client = new JumpServerClient({
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    }, fetchMock);

    // Warm up a session cookie into client.cookies
    await client.healthCheck();

    // Now make an authenticated request which uses Authorization: Bearer
    const token = await client.createConnectionToken({
      assetId: 'asset-1',
      account: { id: 'acc-1', username: 'root' },
      protocol: 'ssh'
    });
    expect(token.id).toBe('conn-token-1');

    // Inspect the createConnectionToken call headers
    const connectionTokenCall = fetchMock.mock.calls.find(([url]) =>
      String(url).includes('/api/v1/authentication/connection-token/')
    );
    expect(connectionTokenCall).toBeDefined();
    const headers = (connectionTokenCall![1] as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer bearer-token-abc');
    expect(headers.Cookie).toBeUndefined();
    expect(headers.Referer).toBe('https://jumpserver.example.com/');
    expect(headers.Origin).toBe('https://jumpserver.example.com');
  });
});

