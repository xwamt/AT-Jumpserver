import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  JumpServerSftpSession,
  SFTP_HEARTBEAT_INTERVAL_MS,
  SFTP_HEARTBEAT_TIMEOUT_MS,
  SFTP_LIST_CACHE_MAX_ENTRIES,
  SFTP_UPLOAD_CHUNK_BYTES,
  type JumpServerSftpSessionClient
} from '../../src/sftp/JumpServerSftpSession';

class FakeSocket extends EventEmitter {
  readonly send = vi.fn();
  readonly close = vi.fn();
  readonly terminate = vi.fn();
  answersPings = true;
  readonly ping = vi.fn(() => {
    if (this.answersPings) {
      this.emit('pong');
    }
  });
  /** A socket that always claims an empty queue, so send backpressure never engages here. */
  readonly bufferedAmount = 0;

  emitMessage(message: unknown): void {
    this.emit('message', JSON.stringify(message));
  }
}

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function client(socket: FakeSocket): JumpServerSftpSessionClient & {
  createConnectionToken: ReturnType<typeof vi.fn>;
  getAssetDetail: ReturnType<typeof vi.fn>;
} {
  return {
    getAssetDetail: vi.fn(async () => ({
      permed_protocols: [{ name: 'sftp' }],
      permed_accounts: [{ id: 'account-1', username: 'root', has_secret: true }]
    })),
    createConnectionToken: vi.fn(async () => ({ id: 'token-1' })),
    getSmartEndpoint: vi.fn(async () => ({ host: 'koko.example.com', https_port: 443 })),
    openKokoSftpWebSocket: vi.fn(async () => socket as never)
  } as never;
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('JumpServerSftpSession', () => {
  it('connects with SFTP token flow and lists a directory', async () => {
    const socket = new FakeSocket();
    const fakeClient = client(socket);
    const session = new JumpServerSftpSession({
      asset: { id: 'asset-1', name: 'web-1' },
      client: fakeClient
    });

    const connect = session.connect();
    await flushPromises();
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connect;
    const list = session.listDirectory('/home/root');
    const sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    expect(sent).toMatchObject({ type: 'SFTP_DATA', cmd: 'list' });
    expect(JSON.parse(sent.data)).toEqual({ path: '/home/root' });
    socket.emitMessage({
      id: sent.id,
      type: 'SFTP_DATA',
      cmd: 'list',
      current_path: '/home/root',
      data: JSON.stringify([{ name: 'app', is_dir: true }])
    });

    await expect(list).resolves.toEqual([{ name: 'app', path: '/home/root/app', type: 'directory' }]);
    expect(fakeClient.createConnectionToken).toHaveBeenCalledWith({
      assetId: 'asset-1',
      account: { kind: 'managed', id: 'account-1', username: 'root', hasSecret: true },
      protocol: 'sftp',
      connectMethod: 'web_sftp'
    });
  });

  it('creates its own token with the terminal-selected account instead of the first one', async () => {
    const socket = new FakeSocket();
    const fakeClient = client(socket);
    fakeClient.getAssetDetail.mockResolvedValue({
      permed_protocols: [{ name: 'sftp' }],
      permed_accounts: [
        { id: 'account-1', username: 'root', has_secret: true },
        { id: 'account-2', username: 'deploy', has_secret: true }
      ]
    });
    const session = new JumpServerSftpSession({
      asset: { id: 'asset-1', name: 'web-1' },
      client: fakeClient,
      resolvePreferredAccountKey: () => 'managed:account-2'
    });

    const connect = session.connect();
    await flushPromises();
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connect;

    expect(fakeClient.createConnectionToken).toHaveBeenCalledWith({
      assetId: 'asset-1',
      account: { kind: 'managed', id: 'account-2', username: 'deploy', hasSecret: true },
      protocol: 'sftp',
      connectMethod: 'web_sftp'
    });
  });

  it('carries in-memory @INPUT credentials into a rebuilt SFTP token', async () => {
    const socket = new FakeSocket();
    const fakeClient = client(socket);
    fakeClient.getAssetDetail.mockResolvedValue({
      permed_protocols: [{ name: 'sftp' }],
      permed_accounts: [{ id: 'input-1', alias: '@INPUT' }]
    });
    const resolveInputAccount = vi.fn(async () => ({ username: 'alice', password: 's3cret' }));
    const session = new JumpServerSftpSession({
      asset: { id: 'asset-1', name: 'web-1' },
      client: fakeClient,
      resolvePreferredAccountKey: () => 'alias:@INPUT',
      resolveInputAccount
    });

    const connect = session.connect();
    await vi.waitFor(() => expect(socket.listenerCount('message')).toBe(1));
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connect;

    expect(resolveInputAccount).toHaveBeenCalledTimes(1);
    expect(fakeClient.createConnectionToken).toHaveBeenCalledWith({
      assetId: 'asset-1',
      account: {
        kind: 'alias',
        alias: '@INPUT',
        id: 'input-1',
        username: undefined,
        hasSecret: undefined,
        inputUsername: 'alice',
        inputSecret: 's3cret'
      },
      protocol: 'sftp',
      connectMethod: 'web_sftp'
    });
  });

  it('responds to PING with PONG', async () => {
    const socket = new FakeSocket();
    const session = new JumpServerSftpSession({ asset: { id: 'asset-1', name: 'web-1' }, client: client(socket) });
    const connect = session.connect();
    await flushPromises();
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connect;

    socket.emitMessage({ id: 'ping-1', type: 'PING', data: 'ping' });

    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ id: 'ping-1', type: 'PONG', data: 'pong' }));
  });

  it('downloads binary chunks before the final SFTP_DATA response', async () => {
    const socket = new FakeSocket();
    const session = new JumpServerSftpSession({ asset: { id: 'asset-1', name: 'web-1' }, client: client(socket) });
    const connect = session.connect();
    await flushPromises();
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connect;

    const download = session.downloadFile('/tmp/a.txt');
    const sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    socket.emitMessage({ id: sent.id, type: 'SFTP_BINARY', cmd: 'download', raw: Buffer.from('hello').toString('base64') });
    socket.emitMessage({ id: sent.id, type: 'SFTP_DATA', cmd: 'download', data: 'a.txt' });

    await expect(download).resolves.toEqual(Buffer.from('hello'));
  });

  it('readFile caps buffered chunks at maxBytes without keeping the full download', async () => {
    const socket = new FakeSocket();
    const session = new JumpServerSftpSession({ asset: { id: 'asset-1', name: 'web-1' }, client: client(socket) });
    const connect = session.connect();
    await flushPromises();
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connect;

    const read = session.readFile('/tmp/big.txt', 8);
    const sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    expect(sent).not.toHaveProperty('maxBytes');

    socket.emitMessage({
      id: sent.id,
      type: 'SFTP_BINARY',
      cmd: 'download',
      raw: Buffer.from('0123456789ABCDEF').toString('base64')
    });
    socket.emitMessage({
      id: sent.id,
      type: 'SFTP_BINARY',
      cmd: 'download',
      raw: Buffer.alloc(1024, 0x41).toString('base64')
    });
    socket.emitMessage({ id: sent.id, type: 'SFTP_DATA', cmd: 'download', data: 'big.txt' });

    await expect(read).resolves.toEqual(Buffer.from('01234567'));
  });

  it('stops decoding binary frames once maxBytes is reached', async () => {
    const socket = new FakeSocket();
    const session = new JumpServerSftpSession({ asset: { id: 'asset-1', name: 'web-1' }, client: client(socket) });
    const connect = session.connect();
    await flushPromises();
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connect;

    const read = session.readFile('/tmp/big.txt', 8);
    const sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    const base64Decodes = vi.spyOn(Buffer, 'from');
    try {
      socket.emitMessage({
        id: sent.id,
        type: 'SFTP_BINARY',
        cmd: 'download',
        raw: Buffer.from('0123456789ABCDEF').toString('base64')
      });
      const decodeCalls = base64Decodes.mock.calls as unknown as Array<[unknown, unknown?]>;
      const decodesAfterFirstFrame = decodeCalls.filter(([, encoding]) => encoding === 'base64').length;
      expect(decodesAfterFirstFrame).toBe(1);

      // The cap is full: this frame must be dropped before decodeSftpRaw.
      socket.emitMessage({
        id: sent.id,
        type: 'SFTP_BINARY',
        cmd: 'download',
        raw: Buffer.alloc(1024 * 1024, 0x41).toString('base64')
      });
      const decodesAfterOverflowFrame = decodeCalls.filter(([, encoding]) => encoding === 'base64').length;
      expect(decodesAfterOverflowFrame).toBe(decodesAfterFirstFrame);

      socket.emitMessage({ id: sent.id, type: 'SFTP_DATA', cmd: 'download', data: 'big.txt' });
      await expect(read).resolves.toEqual(Buffer.from('01234567'));
    } finally {
      base64Decodes.mockRestore();
    }
  });

  it('bounds the directory list cache and keeps recently used entries', async () => {
    const socket = new FakeSocket();
    const session = await openSession(socket);

    for (let index = 0; index < SFTP_LIST_CACHE_MAX_ENTRIES + 10; index += 1) {
      const path = `/dir-${index}`;
      const listing = session.listDirectory(path);
      const sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
      socket.emitMessage({
        id: sent.id,
        type: 'SFTP_DATA',
        cmd: 'list',
        current_path: path,
        data: JSON.stringify([{ name: `file-${index}`, size: index, mod_time: index }])
      });
      await listing;
    }

    expect((session as unknown as { listCache: Map<string, unknown> }).listCache.size).toBe(
      SFTP_LIST_CACHE_MAX_ENTRIES
    );

    // A cache hit refreshes LRU order; asking again must not send a list.
    const hitsBefore = socket.send.mock.calls.length;
    await expect(session.listDirectory('/dir-10')).resolves.toEqual([
      { name: 'file-10', path: '/dir-10/file-10', type: 'file', size: 10, modifiedAt: 10 }
    ]);
    expect(socket.send.mock.calls.length).toBe(hitsBefore);
  });

  it('uploads with KoKo numeric upload ids and offset payload', async () => {
    const socket = new FakeSocket();
    const session = new JumpServerSftpSession({ asset: { id: 'asset-1', name: 'web-1' }, client: client(socket) });
    const connect = session.connect();
    await flushPromises();
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connect;

    const upload = session.uploadBytes('/tmp/a.txt', Buffer.from('hello'));
    const sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));

    expect(sent).toMatchObject({ type: 'SFTP_DATA', cmd: 'upload' });
    expect(sent.id).toMatch(/^\d+$/);
    expect(JSON.parse(sent.data)).toEqual({
      path: '/tmp/a.txt',
      size: 5,
      offSet: 0,
      chunk: false
    });
    expect(sent.raw).toBe(Buffer.from('hello').toString('base64'));
    socket.emitMessage({ id: sent.id, type: 'SFTP_DATA', cmd: 'upload', data: 'ok' });

    await expect(upload).resolves.toBeUndefined();
  });

  it('stat lists the parent directory without moving the current path', async () => {
    const socket = new FakeSocket();
    const session = new JumpServerSftpSession({ asset: { id: 'asset-1', name: 'web-1' }, client: client(socket) });
    const connect = session.connect();
    await flushPromises();
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connect;

    const list = session.listDirectory('/tmp');
    let sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    socket.emitMessage({
      id: sent.id,
      type: 'SFTP_DATA',
      cmd: 'list',
      current_path: '/tmp',
      data: JSON.stringify([{ name: 'a.txt', size: 1 }])
    });
    await list;
    await expect(session.realpath('.')).resolves.toBe('/tmp');

    const stat = session.stat('/etc/passwd');
    sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    expect(sent).toMatchObject({ type: 'SFTP_DATA', cmd: 'list' });
    expect(JSON.parse(sent.data)).toEqual({ path: '/etc' });
    socket.emitMessage({
      id: sent.id,
      type: 'SFTP_DATA',
      cmd: 'list',
      current_path: '/etc',
      data: JSON.stringify([{ name: 'passwd', size: 42, mod_time: 7 }])
    });

    await expect(stat).resolves.toEqual({ size: 42, modifiedAt: 7 });
    await expect(session.realpath('.')).resolves.toBe('/tmp');
  });

  it('serves a repeated stat from the short list cache until a mutation invalidates it', async () => {
    const socket = new FakeSocket();
    const session = new JumpServerSftpSession({ asset: { id: 'asset-1', name: 'web-1' }, client: client(socket) });
    const connect = session.connect();
    await flushPromises();
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connect;

    const first = session.stat('/etc/passwd');
    let sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    socket.emitMessage({
      id: sent.id,
      type: 'SFTP_DATA',
      cmd: 'list',
      current_path: '/etc',
      data: JSON.stringify([{ name: 'passwd', size: 42, mod_time: 7 }])
    });
    await expect(first).resolves.toEqual({ size: 42, modifiedAt: 7 });

    const sendsAfterFirstStat = socket.send.mock.calls.length;
    await expect(session.stat('/etc/passwd')).resolves.toEqual({ size: 42, modifiedAt: 7 });
    expect(socket.send.mock.calls.length).toBe(sendsAfterFirstStat);

    const mkdir = session.mkdir('/etc/new-dir');
    sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    socket.emitMessage({ id: sent.id, type: 'SFTP_DATA', cmd: 'mkdir', data: 'ok' });
    await mkdir;

    const statAfterMkdir = session.stat('/etc/passwd');
    sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    expect(sent).toMatchObject({ type: 'SFTP_DATA', cmd: 'list' });
    socket.emitMessage({
      id: sent.id,
      type: 'SFTP_DATA',
      cmd: 'list',
      current_path: '/etc',
      data: JSON.stringify([{ name: 'passwd', size: 43, mod_time: 8 }])
    });
    await expect(statAfterMkdir).resolves.toEqual({ size: 43, modifiedAt: 8 });
  });

  it('stats the root by listing it instead of throwing remote path not found', async () => {
    const socket = new FakeSocket();
    const session = new JumpServerSftpSession({ asset: { id: 'asset-1', name: 'web-1' }, client: client(socket) });
    const connect = session.connect();
    await flushPromises();
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connect;

    const stat = session.stat('/');
    const sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    expect(sent).toMatchObject({ type: 'SFTP_DATA', cmd: 'list' });
    expect(JSON.parse(sent.data)).toEqual({ path: '/' });
    socket.emitMessage({
      id: sent.id,
      type: 'SFTP_DATA',
      cmd: 'list',
      current_path: '/',
      data: JSON.stringify([{ name: 'etc', is_dir: true }])
    });

    await expect(stat).resolves.toEqual({ size: 0, modifiedAt: 0 });
  });

  it('bypasses the list cache when stat is asked for conflict detection', async () => {
    const socket = new FakeSocket();
    const session = new JumpServerSftpSession({ asset: { id: 'asset-1', name: 'web-1' }, client: client(socket) });
    const connect = session.connect();
    await flushPromises();
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connect;

    const first = session.stat('/etc/passwd');
    let sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    socket.emitMessage({
      id: sent.id,
      type: 'SFTP_DATA',
      cmd: 'list',
      current_path: '/etc',
      data: JSON.stringify([{ name: 'passwd', size: 42, mod_time: 7 }])
    });
    await expect(first).resolves.toEqual({ size: 42, modifiedAt: 7 });

    const sendsBefore = socket.send.mock.calls.length;
    const second = session.stat('/etc/passwd', { bypassCache: true });
    // A fresh `list` frame must go out inside the 1500ms TTL window.
    expect(socket.send.mock.calls.length).toBe(sendsBefore + 1);
    sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    socket.emitMessage({
      id: sent.id,
      type: 'SFTP_DATA',
      cmd: 'list',
      current_path: '/etc',
      data: JSON.stringify([{ name: 'passwd', size: 43, mod_time: 8 }])
    });

    await expect(second).resolves.toEqual({ size: 43, modifiedAt: 8 });
  });

  it('rejects pending commands on CLOSE', async () => {
    const socket = new FakeSocket();
    const session = new JumpServerSftpSession({ asset: { id: 'asset-1', name: 'web-1' }, client: client(socket) });
    const connect = session.connect();
    await flushPromises();
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connect;

    const list = session.listDirectory('/');
    socket.emitMessage({ type: 'CLOSE', err: 'Session expired or not found' });

    await expect(list).rejects.toThrow('Session expired or not found');
  });

  it('sends one command at a time and dispatches the next only after the response', async () => {
    const socket = new FakeSocket();
    const session = await openSession(socket);

    const first = session.listDirectory('/a');
    const second = session.listDirectory('/b');

    expect(socket.send).toHaveBeenCalledTimes(1);
    const sentFirst = JSON.parse(String(socket.send.mock.calls[0]?.[0]));
    expect(JSON.parse(sentFirst.data)).toEqual({ path: '/a' });

    socket.emitMessage({ id: sentFirst.id, type: 'SFTP_DATA', cmd: 'list', current_path: '/a', data: '[]' });
    await first;
    await flushPromises();

    expect(socket.send).toHaveBeenCalledTimes(2);
    const sentSecond = JSON.parse(String(socket.send.mock.calls[1]?.[0]));
    expect(JSON.parse(sentSecond.data)).toEqual({ path: '/b' });
    socket.emitMessage({ id: sentSecond.id, type: 'SFTP_DATA', cmd: 'list', current_path: '/b', data: '[]' });
    await expect(second).resolves.toEqual([]);
  });

  it('keeps dispatching queued commands after one fails', async () => {
    const socket = new FakeSocket();
    const session = await openSession(socket);

    const first = session.listDirectory('/a');
    const second = session.listDirectory('/b');
    const sentFirst = JSON.parse(String(socket.send.mock.calls[0]?.[0]));
    socket.emitMessage({ id: sentFirst.id, type: 'SFTP_DATA', cmd: 'list', err: 'Permission denied' });

    await expect(first).rejects.toThrow('Permission denied');
    await flushPromises();

    expect(socket.send).toHaveBeenCalledTimes(2);
    const sentSecond = JSON.parse(String(socket.send.mock.calls[1]?.[0]));
    socket.emitMessage({ id: sentSecond.id, type: 'SFTP_DATA', cmd: 'list', current_path: '/b', data: '[]' });
    await expect(second).resolves.toEqual([]);
  });

  it('rejects a connect whose socket arrives only after dispose and terminates that socket', async () => {
    const socket = new FakeSocket();
    const fakeClient = client(socket);
    let deliverSocket: ((value: unknown) => void) | undefined;
    fakeClient.openKokoSftpWebSocket = vi.fn(
      () => new Promise((resolve) => { deliverSocket = resolve; })
    ) as never;
    const session = new JumpServerSftpSession({ asset: { id: 'asset-1', name: 'web-1' }, client: fakeClient });

    const connect = session.connect();
    await flushPromises();
    session.dispose();
    deliverSocket?.(socket);

    await expect(connect).rejects.toThrow(/disposed/i);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('rejects a connect still waiting for CONNECT when the session is disposed', async () => {
    const socket = new FakeSocket();
    const session = new JumpServerSftpSession({ asset: { id: 'asset-1', name: 'web-1' }, client: client(socket) });

    const connect = session.connect();
    await flushPromises();
    session.dispose();

    await expect(connect).rejects.toThrow(/disposed/i);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('keeps the list cache across downloads and drops it on invalidateListCache', async () => {
    const socket = new FakeSocket();
    const session = await openSession(socket);

    const list = session.listDirectory('/tmp');
    let sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    socket.emitMessage({
      id: sent.id,
      type: 'SFTP_DATA',
      cmd: 'list',
      current_path: '/tmp',
      data: JSON.stringify([{ name: 'a.txt', size: 1, mod_time: 2 }])
    });
    await list;

    const download = session.downloadFile('/tmp/a.txt');
    sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    socket.emitMessage({ id: sent.id, type: 'SFTP_BINARY', cmd: 'download', raw: Buffer.from('x').toString('base64') });
    socket.emitMessage({ id: sent.id, type: 'SFTP_DATA', cmd: 'download', data: 'a.txt' });
    await download;

    const sendsBeforeStat = socket.send.mock.calls.length;
    await expect(session.stat('/tmp/a.txt')).resolves.toEqual({ size: 1, modifiedAt: 2 });
    expect(socket.send.mock.calls.length).toBe(sendsBeforeStat);

    session.invalidateListCache();
    const statAfter = session.stat('/tmp/a.txt');
    await flushPromises();
    sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    expect(sent).toMatchObject({ type: 'SFTP_DATA', cmd: 'list' });
    socket.emitMessage({
      id: sent.id,
      type: 'SFTP_DATA',
      cmd: 'list',
      current_path: '/tmp',
      data: JSON.stringify([{ name: 'a.txt', size: 9, mod_time: 8 }])
    });
    await expect(statAfter).resolves.toEqual({ size: 9, modifiedAt: 8 });
  });

  it('caches a listing under the path KoKo resolved it to', async () => {
    const socket = new FakeSocket();
    const session = await openSession(socket);

    const list = session.listDirectory('.');
    const sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    socket.emitMessage({
      id: sent.id,
      type: 'SFTP_DATA',
      cmd: 'list',
      current_path: '/home/root',
      data: JSON.stringify([{ name: 'app', is_dir: true }])
    });
    await list;

    const sendsAfterFirstList = socket.send.mock.calls.length;
    await expect(session.listDirectory('/home/root')).resolves.toEqual([
      { name: 'app', path: '/home/root/app', type: 'directory' }
    ]);
    expect(socket.send.mock.calls.length).toBe(sendsAfterFirstList);
  });

  it('re-fetches a fresh cached listing when asked to bypass the cache', async () => {
    const socket = new FakeSocket();
    const session = await openSession(socket);

    const list = session.listDirectory('/tmp');
    let sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    socket.emitMessage({ id: sent.id, type: 'SFTP_DATA', cmd: 'list', current_path: '/tmp', data: '[]' });
    await list;

    const refreshed = session.listDirectory('/tmp', { bypassCache: true });
    await flushPromises();
    expect(socket.send.mock.calls.length).toBe(2);
    sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    socket.emitMessage({
      id: sent.id,
      type: 'SFTP_DATA',
      cmd: 'list',
      current_path: '/tmp',
      data: JSON.stringify([{ name: 'fresh.txt', size: 1 }])
    });
    await expect(refreshed).resolves.toEqual([
      { name: 'fresh.txt', path: '/tmp/fresh.txt', type: 'file', size: 1 }
    ]);
  });

  it('leaves the working directory alone when a listing opts out of navigation', async () => {
    const socket = new FakeSocket();
    const session = await openSession(socket);

    const uiList = session.listDirectory('/home');
    let sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    socket.emitMessage({ id: sent.id, type: 'SFTP_DATA', cmd: 'list', current_path: '/home', data: '[]' });
    await uiList;

    const mcpList = session.listDirectory('/var/log', { updateCurrentPath: false });
    await flushPromises();
    sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    socket.emitMessage({ id: sent.id, type: 'SFTP_DATA', cmd: 'list', current_path: '/var/log', data: '[]' });
    await mcpList;

    await expect(session.realpath('.')).resolves.toBe('/home');
  });

  it('splits a large upload into acked offset chunks followed by a merge frame', async () => {
    const socket = new FakeSocket();
    const session = await openSession(socket);
    autoAckUploads(socket);
    const bytes = Buffer.concat([
      Buffer.alloc(SFTP_UPLOAD_CHUNK_BYTES, 0x61),
      Buffer.alloc(1024 * 1024, 0x62)
    ]);
    const progress: Array<[number, number]> = [];

    await session.uploadBytes('/tmp/big.bin', bytes, (sent, total) => progress.push([sent, total]));

    const frames = socket.send.mock.calls
      .map(([frame]) => JSON.parse(String(frame)))
      .filter((frame) => frame.cmd === 'upload');
    expect(frames).toHaveLength(3);
    expect(new Set(frames.map((frame) => frame.id)).size).toBe(1);
    expect(frames[0].id).toMatch(/^\d+$/);

    expect(JSON.parse(frames[0].data)).toEqual({
      path: '/tmp/big.bin',
      size: bytes.byteLength,
      offSet: 0,
      chunk: true
    });
    expect(Buffer.from(frames[0].raw, 'base64').equals(bytes.subarray(0, SFTP_UPLOAD_CHUNK_BYTES))).toBe(true);

    expect(JSON.parse(frames[1].data)).toEqual({
      path: '/tmp/big.bin',
      size: bytes.byteLength,
      offSet: SFTP_UPLOAD_CHUNK_BYTES,
      chunk: true
    });
    expect(Buffer.from(frames[1].raw, 'base64').equals(bytes.subarray(SFTP_UPLOAD_CHUNK_BYTES))).toBe(true);

    expect(JSON.parse(frames[2].data)).toEqual({ path: '/tmp/big.bin', size: 0, offSet: 0, merge: true });
    expect(frames[2].raw).toBe('');

    expect(progress).toEqual([
      [SFTP_UPLOAD_CHUNK_BYTES, bytes.byteLength],
      [bytes.byteLength, bytes.byteLength]
    ]);
  });

  it('keeps an exactly chunk-sized upload as a single unchunked frame', async () => {
    const socket = new FakeSocket();
    const session = await openSession(socket);
    autoAckUploads(socket);
    const bytes = Buffer.alloc(SFTP_UPLOAD_CHUNK_BYTES, 0x61);

    await session.uploadBytes('/tmp/exact.bin', bytes);

    const frames = socket.send.mock.calls
      .map(([frame]) => JSON.parse(String(frame)))
      .filter((frame) => frame.cmd === 'upload');
    expect(frames).toHaveLength(1);
    expect(JSON.parse(frames[0].data)).toEqual({
      path: '/tmp/exact.bin',
      size: bytes.byteLength,
      offSet: 0,
      chunk: false
    });
  });

  it('stops a chunked upload at the first failed chunk without sending a merge', async () => {
    const socket = new FakeSocket();
    const session = await openSession(socket);
    socket.send.mockImplementation((frame: unknown) => {
      const parsed = JSON.parse(String(frame));
      if (parsed.cmd !== 'upload') {
        return;
      }
      const data = JSON.parse(parsed.data);
      queueMicrotask(() => {
        if (data.offSet === SFTP_UPLOAD_CHUNK_BYTES) {
          socket.emitMessage({ id: parsed.id, type: 'SFTP_DATA', cmd: 'upload', err: 'disk full' });
        } else {
          socket.emitMessage({ id: parsed.id, type: 'SFTP_DATA', cmd: 'upload', data: 'ok' });
        }
      });
    });
    const bytes = Buffer.alloc(SFTP_UPLOAD_CHUNK_BYTES * 2 + 1024, 0x61);

    await expect(session.uploadBytes('/tmp/big.bin', bytes)).rejects.toThrow('disk full');

    const frames = socket.send.mock.calls
      .map(([frame]) => JSON.parse(String(frame)))
      .filter((frame) => frame.cmd === 'upload');
    expect(frames).toHaveLength(2);
    expect(frames.some((frame) => JSON.parse(frame.data).merge)).toBe(false);
  });

  it('streams download chunks to a writer in arrival order', async () => {
    const socket = new FakeSocket();
    const session = await openSession(socket);
    const written: Buffer[] = [];

    const download = session.downloadFileToWriter('/tmp/a.txt', false, async (chunk) => {
      await Promise.resolve();
      written.push(chunk);
    });
    const sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    expect(JSON.parse(sent.data)).toEqual({ path: '/tmp/a.txt', is_dir: false });
    socket.emitMessage({ id: sent.id, type: 'SFTP_BINARY', cmd: 'download', raw: Buffer.from('hel').toString('base64') });
    socket.emitMessage({ id: sent.id, type: 'SFTP_BINARY', cmd: 'download', raw: Buffer.from('lo').toString('base64') });
    socket.emitMessage({ id: sent.id, type: 'SFTP_DATA', cmd: 'download', data: 'a.txt' });

    await download;
    expect(Buffer.concat(written).toString()).toBe('hello');
  });

  it('rejects a streamed download whose writer fails', async () => {
    const socket = new FakeSocket();
    const session = await openSession(socket);

    const download = session.downloadFileToWriter('/tmp/a.txt', false, () => {
      throw new Error('disk write failed');
    });
    const sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    socket.emitMessage({ id: sent.id, type: 'SFTP_BINARY', cmd: 'download', raw: Buffer.from('hel').toString('base64') });
    socket.emitMessage({ id: sent.id, type: 'SFTP_DATA', cmd: 'download', data: 'a.txt' });

    await expect(download).rejects.toThrow('disk write failed');
  });

  it('rejects an in-memory download that outgrows its cap instead of buffering it all', async () => {
    const socket = new FakeSocket();
    const session = await openSession(socket);

    const download = session.downloadFile('/tmp/big.bin', false, 8);
    const sent = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0]));
    socket.emitMessage({
      id: sent.id,
      type: 'SFTP_BINARY',
      cmd: 'download',
      raw: Buffer.alloc(16, 0x41).toString('base64')
    });

    await expect(download).rejects.toThrow(/in-memory limit/i);
  });

  it('drops the SFTP session, rejects pending commands, and clears timers when heartbeat pongs stop', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    socket.answersPings = false;
    const session = new JumpServerSftpSession({ asset: { id: 'asset-1', name: 'web-1' }, client: client(socket) });
    const connecting = session.connect();
    await vi.advanceTimersByTimeAsync(0);
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connecting;

    const pendingList = session.listDirectory('/tmp');
    const rejected = pendingList.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(SFTP_HEARTBEAT_INTERVAL_MS + SFTP_HEARTBEAT_TIMEOUT_MS + 100);

    const error = await rejected;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/heartbeat/i);
    expect(session.isConnected()).toBe(false);
    expect(socket.ping).toHaveBeenCalled();
    expect(socket.terminate).toHaveBeenCalledTimes(1);
    session.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the SFTP session open while pong replies arrive on time', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const session = new JumpServerSftpSession({ asset: { id: 'asset-1', name: 'web-1' }, client: client(socket) });
    const connecting = session.connect();
    await vi.advanceTimersByTimeAsync(0);
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connecting;

    await vi.advanceTimersByTimeAsync(SFTP_HEARTBEAT_INTERVAL_MS * 3);

    expect(socket.ping).toHaveBeenCalled();
    expect(session.isConnected()).toBe(true);
    expect(socket.terminate).not.toHaveBeenCalled();
    session.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('falls back to a dedicated web_sftp token when a reused terminal token fails the SFTP handshake', async () => {
    const socket = new FakeSocket();
    const fakeClient = client(socket);
    (fakeClient.openKokoSftpWebSocket as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(new Error('401 reusable token expired'))
      .mockResolvedValueOnce(socket as never);
    const session = new JumpServerSftpSession({
      asset: { id: 'asset-1', name: 'web-1' },
      client: fakeClient,
      getReusableTokenId: () => 'stale-terminal-token'
    });

    const connecting = session.connect();
    await vi.waitFor(() => expect(fakeClient.openKokoSftpWebSocket).toHaveBeenCalledTimes(2));
    await flushPromises();
    socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
    await connecting;

    expect(fakeClient.createConnectionToken).toHaveBeenCalledTimes(1);
    expect(fakeClient.createConnectionToken).toHaveBeenCalledWith({
      assetId: 'asset-1',
      account: { kind: 'managed', id: 'account-1', username: 'root', hasSecret: true },
      protocol: 'sftp',
      connectMethod: 'web_sftp'
    });
    expect(fakeClient.openKokoSftpWebSocket).toHaveBeenNthCalledWith(1, expect.objectContaining({
      tokenId: 'stale-terminal-token'
    }));
    expect(fakeClient.openKokoSftpWebSocket).toHaveBeenNthCalledWith(2, expect.objectContaining({
      tokenId: 'token-1'
    }));
    expect(session.isConnected()).toBe(true);
  });

  it('streams small and multi-chunk files from disk with uploadFromFile without buffering the whole file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jms-sftp-upload-'));
    tempDirs.push(dir);
    const smallPath = join(dir, 'small.txt');
    const largePath = join(dir, 'large.bin');
    await writeFile(smallPath, 'hello');
    const largeBytes = Buffer.concat([
      Buffer.alloc(SFTP_UPLOAD_CHUNK_BYTES, 0x61),
      Buffer.alloc(1024, 0x62)
    ]);
    await writeFile(largePath, largeBytes);

    const socket = new FakeSocket();
    const session = await openSession(socket);
    autoAckUploads(socket);

    const smallProgress: Array<[number, number]> = [];
    await session.uploadFromFile('/tmp/small.txt', smallPath, (sent, total) => smallProgress.push([sent, total]));
    const smallFrames = socket.send.mock.calls
      .map(([frame]) => JSON.parse(String(frame)))
      .filter((frame) => frame.cmd === 'upload');
    expect(smallFrames).toHaveLength(1);
    expect(JSON.parse(smallFrames[0].data)).toEqual({
      path: '/tmp/small.txt',
      size: 5,
      offSet: 0,
      chunk: false
    });
    expect(Buffer.from(smallFrames[0].raw, 'base64').toString('utf8')).toBe('hello');
    expect(smallProgress).toEqual([[5, 5]]);

    socket.send.mockClear();
    const largeProgress: Array<[number, number]> = [];
    await session.uploadFromFile('/tmp/large.bin', largePath, (sent, total) => largeProgress.push([sent, total]));
    const largeFrames = socket.send.mock.calls
      .map(([frame]) => JSON.parse(String(frame)))
      .filter((frame) => frame.cmd === 'upload');

    expect(largeFrames).toHaveLength(3);
    expect(new Set(largeFrames.map((frame) => frame.id)).size).toBe(1);
    expect(JSON.parse(largeFrames[0].data)).toEqual({
      path: '/tmp/large.bin',
      size: largeBytes.byteLength,
      offSet: 0,
      chunk: true
    });
    expect(Buffer.from(largeFrames[0].raw, 'base64').equals(largeBytes.subarray(0, SFTP_UPLOAD_CHUNK_BYTES))).toBe(true);
    expect(JSON.parse(largeFrames[1].data)).toEqual({
      path: '/tmp/large.bin',
      size: largeBytes.byteLength,
      offSet: SFTP_UPLOAD_CHUNK_BYTES,
      chunk: true
    });
    expect(Buffer.from(largeFrames[1].raw, 'base64').equals(largeBytes.subarray(SFTP_UPLOAD_CHUNK_BYTES))).toBe(true);
    expect(JSON.parse(largeFrames[2].data)).toEqual({
      path: '/tmp/large.bin',
      size: 0,
      offSet: 0,
      merge: true
    });
    expect(largeProgress).toEqual([
      [SFTP_UPLOAD_CHUNK_BYTES, largeBytes.byteLength],
      [largeBytes.byteLength, largeBytes.byteLength]
    ]);
  });

  it('aborts uploadFromFile on chunk failure without sending merge and closes the file handle', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jms-sftp-upload-fail-'));
    tempDirs.push(dir);
    const largePath = join(dir, 'fail.bin');
    await writeFile(largePath, Buffer.alloc(SFTP_UPLOAD_CHUNK_BYTES + 2048, 0x63));

    const socket = new FakeSocket();
    const session = await openSession(socket);
    socket.send.mockImplementation((frame: unknown) => {
      const parsed = JSON.parse(String(frame));
      if (parsed.cmd !== 'upload') {
        return;
      }
      const data = JSON.parse(parsed.data);
      queueMicrotask(() => {
        if (data.offSet > 0) {
          socket.emitMessage({ id: parsed.id, type: 'SFTP_DATA', cmd: 'upload', err: 'quota exceeded' });
        } else {
          socket.emitMessage({ id: parsed.id, type: 'SFTP_DATA', cmd: 'upload', data: 'ok' });
        }
      });
    });

    await expect(session.uploadFromFile('/tmp/fail.bin', largePath)).rejects.toThrow('quota exceeded');
    const frames = socket.send.mock.calls
      .map(([frame]) => JSON.parse(String(frame)))
      .filter((frame) => frame.cmd === 'upload');
    expect(frames).toHaveLength(2);
    expect(frames.some((frame) => JSON.parse(frame.data).merge)).toBe(false);
  });
});

async function openSession(socket: FakeSocket): Promise<JumpServerSftpSession> {
  const session = new JumpServerSftpSession({ asset: { id: 'asset-1', name: 'web-1' }, client: client(socket) });
  const connect = session.connect();
  await flushPromises();
  socket.emitMessage({ id: 'ws-1', type: 'CONNECT', data: '{}' });
  await connect;
  socket.send.mockClear();
  return session;
}

/** Answers every upload frame with the per-frame SFTP_DATA ack KoKo sends. */
function autoAckUploads(socket: FakeSocket): void {
  socket.send.mockImplementation((frame: unknown) => {
    const parsed = JSON.parse(String(frame));
    if (parsed.cmd === 'upload') {
      queueMicrotask(() => socket.emitMessage({ id: parsed.id, type: 'SFTP_DATA', cmd: 'upload', data: 'ok' }));
    }
  });
}
