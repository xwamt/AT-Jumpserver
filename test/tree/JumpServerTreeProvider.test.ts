import { describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { BastionTreeItem } from '../../src/tree/BastionTreeItem';
import { JumpServerTreeProvider } from '../../src/tree/JumpServerTreeProvider';
import { AssetTreeItem, GroupTreeItem, getAssetOpenKind } from '../../src/tree/TreeItems';

const b1Bastion = {
  id: 'b1',
  name: 'Prod JMS',
  baseUrl: 'https://prod.example.com',
  orgId: '',
  username: 'a',
  verifyTls: true,
  authMode: 'password' as const,
  accessKeyId: '',
  updatedAt: 1
};

const assets = [
  { id: 'asset-1', name: 'web-1', address: '10.0.0.10', platform: 'Linux', category: 'host', type: 'server', zoneName: 'zone-a', nodePath: ['Production', 'Web'], protocolNames: ['ssh'], bastionId: 'b1', raw: {} },
  { id: 'asset-2', name: 'db-1', address: '10.0.0.11', platform: 'Linux', category: 'host', type: 'server', zoneName: 'zone-a', nodePath: ['Production', 'DB'], protocolNames: ['ssh'], bastionId: 'b1', raw: {} },
  { id: 'asset-5', name: 'gateway-1', address: '10.0.0.12', platform: 'Linux', category: 'host', type: 'server', zoneName: 'Gateway', nodePath: ['Production', 'Network', 'Gateway'], protocolNames: ['ssh'], bastionId: 'b1', raw: {} },
  { id: 'asset-3', name: 'ops-1', address: '', platform: 'Linux', category: 'host', type: 'server', zoneName: 'Ops', nodePath: [], protocolNames: ['ssh'], bastionId: 'b1', raw: {} },
  { id: 'asset-4', name: 'misc-1', address: '', platform: '', category: 'host', type: 'server', zoneName: '', nodePath: [], protocolNames: ['ssh'], bastionId: 'b1', raw: {} }
];

const prod = '11111111-1111-1111-1111-111111111111';
const testId = '22222222-2222-2222-2222-222222222222';
const shared = (bastionId: string, name: string) => ({
  id: 'asset-1',
  name,
  address: '10.0.0.10',
  platform: 'Linux',
  category: 'host',
  type: 'server',
  zoneName: 'DEFAULT',
  nodePath: ['DEFAULT'],
  protocolNames: ['ssh'],
  bastionId,
  raw: {}
});

describe('JumpServerTreeProvider', () => {
  it('uses one root per bastion and unique ids when asset ids collide', async () => {
    const provider = new JumpServerTreeProvider({
      listBastions: async () => [
        { id: prod, name: 'Prod JMS', baseUrl: 'https://prod.example.com', orgId: '', username: 'a', verifyTls: true, authMode: 'password' as const, accessKeyId: '', updatedAt: 1 },
        { id: testId, name: 'Test JMS', baseUrl: 'https://test.example.com', orgId: '', username: 'a', verifyTls: true, authMode: 'password' as const, accessKeyId: '', updatedAt: 1 }
      ],
      listCachedAssets: async () => [shared(prod, 'prod-web'), shared(testId, 'test-web')],
      listCachedAssetNodes: async () => []
    });

    const roots = await provider.getChildren();
    expect(roots.map((item) => item.label)).toEqual(['Prod JMS', 'Test JMS']);
    expect(roots[0].id).toBe(`bastion:${prod}`);
    const prodRoot = roots[0] as BastionTreeItem;
    const testRoot = roots[1] as BastionTreeItem;
    const prodDefault = (await provider.getChildren(prodRoot)).find((item) => item.label === 'DEFAULT') as GroupTreeItem;
    const testDefault = (await provider.getChildren(testRoot)).find((item) => item.label === 'DEFAULT') as GroupTreeItem;
    const [prodAsset] = await provider.getChildren(prodDefault);
    const [testAsset] = await provider.getChildren(testDefault);
    expect(prodAsset.id).toBe(`asset:${prod}/asset-1`);
    expect(testAsset.id).toBe(`asset:${testId}/asset-1`);
    expect((prodAsset as AssetTreeItem).asset.bastionId).toBe(prod);
  });

  it('shows an empty-state row when no bastions are configured', async () => {
    const provider = new JumpServerTreeProvider({
      listBastions: async () => [],
      listCachedAssets: async () => []
    });
    const roots = await provider.getChildren();
    expect(roots).toHaveLength(1);
    expect(roots[0].label).toBe('Add JumpServer to get started');
  });

  it('groups root nodes by first nodePath segment, zoneName, and Default', async () => {
    const provider = new JumpServerTreeProvider({
      listBastions: async () => [b1Bastion],
      listCachedAssets: async () => assets
    });

    const [bastionRoot] = await provider.getChildren();
    const roots = await provider.getChildren(bastionRoot);

    expect(roots.map((item) => item.label)).toEqual(['Default', 'Ops', 'Production']);
    expect(roots.every((item) => item instanceof GroupTreeItem)).toBe(true);
  });

  it('walks nested nodePath groups down to asset nodes', async () => {
    const provider = new JumpServerTreeProvider({
      listBastions: async () => [b1Bastion],
      listCachedAssets: async () => assets
    });
    const [bastionRoot] = await provider.getChildren();
    const production = (await provider.getChildren(bastionRoot)).find((item) => item.label === 'Production') as GroupTreeItem;
    const productionChildren = await provider.getChildren(production);
    const web = productionChildren.find((item) => item.label === 'Web') as GroupTreeItem;
    const webChildren = await provider.getChildren(web);

    expect(productionChildren.map((item) => item.label)).toEqual(['DB', 'Network', 'Web']);
    expect(webChildren).toHaveLength(1);
    expect(webChildren[0]).toBeInstanceOf(AssetTreeItem);
    expect((webChildren[0] as AssetTreeItem).asset.id).toBe('asset-1');
  });

  it('walks JumpServer directories deeper than two levels', async () => {
    const provider = new JumpServerTreeProvider({
      listBastions: async () => [b1Bastion],
      listCachedAssets: async () => assets
    });
    const [bastionRoot] = await provider.getChildren();
    const production = (await provider.getChildren(bastionRoot)).find((item) => item.label === 'Production') as GroupTreeItem;
    const network = (await provider.getChildren(production)).find((item) => item.label === 'Network') as GroupTreeItem;
    const gateway = (await provider.getChildren(network)).find((item) => item.label === 'Gateway') as GroupTreeItem;
    const gatewayChildren = await provider.getChildren(gateway);

    expect(gateway.path).toEqual(['Production', 'Network', 'Gateway']);
    expect(gatewayChildren).toHaveLength(1);
    expect(gatewayChildren[0]).toBeInstanceOf(AssetTreeItem);
    expect((gatewayChildren[0] as AssetTreeItem).asset.id).toBe('asset-5');
  });

  it('uses address or platform as asset description', async () => {
    const provider = new JumpServerTreeProvider({
      listBastions: async () => [b1Bastion],
      listCachedAssets: async () => assets
    });
    const [bastionRoot] = await provider.getChildren();
    const ops = (await provider.getChildren(bastionRoot)).find((item) => item.label === 'Ops') as GroupTreeItem;
    const [asset] = await provider.getChildren(ops);

    expect(asset).toBeInstanceOf(AssetTreeItem);
    expect((asset as AssetTreeItem).description).toBe('Linux');
  });

  it('marks non-default trust in the asset description and tooltip', async () => {
    const provider = new JumpServerTreeProvider({
      listBastions: async () => [b1Bastion],
      listCachedAssets: async () => [
        { ...shared('b1', 'a-full'), id: 'asset-1' },
        { ...shared('b1', 'b-policy'), id: 'asset-2' },
        { ...shared('b1', 'c-plain'), id: 'asset-3' }
      ],
      listCachedAssetNodes: async () => [],
      listAssetTrustOverrides: async () => ({ 'b1/asset-1': 'full', 'b1/asset-2': 'policy' })
    });
    const [root] = await provider.getChildren();
    const group = (await provider.getChildren(root))[0] as GroupTreeItem;
    const [full, policy, plain] = await provider.getChildren(group) as AssetTreeItem[];

    expect(full.description).toBe('10.0.0.10 · Full trust');
    expect(String(full.tooltip)).toContain('Agent command trust: Full trust');
    expect(policy.description).toBe('10.0.0.10 · Limited trust');
    expect(String(policy.tooltip)).toContain('Agent command trust: Limited trust');
    expect(plain.description).toBe('10.0.0.10');
    expect(String(plain.tooltip)).toContain('Agent command trust: Untrusted');
    // Trust never changes identity, menus, or activation.
    expect(full.id).toBe('asset:b1/asset-1');
    expect(full.contextValue).toBe(plain.contextValue);
    expect(full.command).toEqual({ command: 'jumpserverManager.connect', title: 'Connect', arguments: [full] });
    expect(full.iconPath).toEqual(new vscode.ThemeIcon('terminal'));
  });

  it('applies trust decorations to assets attached to JumpServer nodes', async () => {
    const provider = new JumpServerTreeProvider({
      listBastions: async () => [b1Bastion],
      listCachedAssetNodes: async () => [
        { id: 'node-default', name: 'DEFAULT', path: ['DEFAULT'], assetIds: ['asset-1'], bastionId: 'b1', raw: {} }
      ],
      listCachedAssets: async () => [{ ...shared('b1', 'web-1'), id: 'asset-1' }],
      listAssetTrustOverrides: async () => ({ 'b1/asset-1': 'policy' })
    });
    const [bastionRoot] = await provider.getChildren();
    const [defaultNode] = await provider.getChildren(bastionRoot);
    const [asset] = await provider.getChildren(defaultNode as GroupTreeItem) as AssetTreeItem[];

    expect(asset.description).toBe('10.0.0.10 · Limited trust');
    expect(String(asset.tooltip)).toContain('Agent command trust: Limited trust');
  });

  it('renders unchanged when the source has no trust overlay method', async () => {
    const provider = new JumpServerTreeProvider({
      listBastions: async () => [b1Bastion],
      listCachedAssets: async () => assets,
      listCachedAssetNodes: async () => []
    });
    const [bastionRoot] = await provider.getChildren();
    const ops = (await provider.getChildren(bastionRoot)).find((item) => item.label === 'Ops') as GroupTreeItem;
    const [asset] = await provider.getChildren(ops) as AssetTreeItem[];

    // Byte-identical to the pre-trust rendering: no suffix, same identity.
    expect(asset.description).toBe('Linux');
    expect(asset.id).toBe('asset:b1/asset-3');
    expect(asset.contextValue).toBe('jumpserverAsset');
    expect(asset.command).toEqual({ command: 'jumpserverManager.connect', title: 'Connect', arguments: [asset] });
    expect(asset.iconPath).toEqual(new vscode.ThemeIcon('terminal'));
    // The tooltip states the (default) trust level on every asset.
    expect(asset.tooltip).toBe('ops-1\nAgent command trust: Untrusted');
  });


  it('marks MySQL, Redis, and unsupported database assets without hiding them', () => {
    const mysql = new AssetTreeItem({
      id: 'mysql-1',
      name: 'mysql-1',
      address: 'db.example.com',
      platform: 'MySQL',
      category: 'database',
      type: 'mysql',
      zoneName: '',
      nodePath: [],
      protocolNames: [],
      bastionId: 'b1', raw: {}
    });
    const redis = new AssetTreeItem({
      id: 'redis-1',
      name: 'redis-1',
      address: 'redis.example.com',
      platform: 'Redis6+',
      category: 'database',
      type: 'redis',
      zoneName: '',
      nodePath: [],
      protocolNames: [],
      bastionId: 'b1', raw: {}
    });
    const postgresql = new AssetTreeItem({
      id: 'pg-1',
      name: 'pg-1',
      address: 'pg.example.com',
      platform: 'PostgreSQL',
      category: 'database',
      type: 'postgresql',
      zoneName: '',
      nodePath: [],
      protocolNames: [],
      bastionId: 'b1', raw: {}
    });

    expect(getAssetOpenKind(mysql.asset)).toBe('mysql');
    expect(mysql.contextValue).toBe('jumpserverMysqlAsset');
    expect(mysql.iconPath).toEqual(new vscode.ThemeIcon('database'));
    expect(mysql.description).toBe('db.example.com - MySQL');
    expect(mysql.tooltip).toBe('mysql-1 (db.example.com) - MySQL\nAgent command trust: Untrusted');
    expect(getAssetOpenKind(redis.asset)).toBe('redis');
    expect(redis.contextValue).toBe('jumpserverRedisAsset');
    expect(redis.iconPath).toEqual(new vscode.ThemeIcon('database'));
    expect(redis.description).toBe('redis.example.com - Redis');
    expect(redis.tooltip).toBe('redis-1 (redis.example.com) - Redis\nAgent command trust: Untrusted');
    expect(getAssetOpenKind(postgresql.asset)).toBe('unsupported');
    expect(postgresql.contextValue).toBe('jumpserverUnsupportedAsset');
    expect(postgresql.iconPath).toEqual(new vscode.ThemeIcon('circle-slash'));
  });

  it('marks Kubernetes and Telnet Web CLI assets as connectable', () => {
    const k8s = new AssetTreeItem({
      id: 'k8s-1',
      name: 'k8s-1',
      address: 'k8s.example.com',
      platform: 'Kubernetes',
      category: 'k8s',
      type: 'k8s',
      zoneName: '',
      nodePath: [],
      protocolNames: ['k8s'],
      bastionId: 'b1', raw: {}
    });
    const kubernetes = new AssetTreeItem({
      id: 'k8s-2',
      name: 'k8s-2',
      address: 'k8s2.example.com',
      platform: 'Kubernetes',
      category: 'k8s',
      type: 'kubernetes',
      zoneName: '',
      nodePath: [],
      protocolNames: ['kubernetes'],
      bastionId: 'b1', raw: {}
    });
    const telnet = new AssetTreeItem({
      id: 'telnet-1',
      name: 'telnet-1',
      address: 'telnet.example.com',
      platform: 'Telnet',
      category: 'host',
      type: 'telnet',
      zoneName: '',
      nodePath: [],
      protocolNames: ['telnet'],
      bastionId: 'b1', raw: {}
    });

    expect(getAssetOpenKind(k8s.asset)).toBe('k8s');
    expect(k8s.contextValue).toBe('jumpserverK8sAsset');
    expect(k8s.iconPath).toEqual(new vscode.ThemeIcon('symbol-namespace'));
    expect(k8s.description).toBe('k8s.example.com - Kubernetes');
    expect(getAssetOpenKind(kubernetes.asset)).toBe('k8s');
    expect(kubernetes.contextValue).toBe('jumpserverK8sAsset');
    expect(getAssetOpenKind(telnet.asset)).toBe('telnet');
    expect(telnet.contextValue).toBe('jumpserverTelnetAsset');
    expect(telnet.iconPath).toEqual(new vscode.ThemeIcon('terminal'));
    expect(telnet.description).toBe('telnet.example.com - Telnet');
  });

  it('assigns distinct ThemeIcons to bastion and group tree items', () => {
    const bastionItem = new BastionTreeItem(b1Bastion);
    const groupItem = new GroupTreeItem(['Production'], 'b1');

    expect(bastionItem.iconPath).toEqual(new vscode.ThemeIcon('server-environment'));
    expect(groupItem.iconPath).toEqual(new vscode.ThemeIcon('folder'));
  });

  it('routes MySQL database assets to the terminal even if cached protocols include ssh', () => {
    const mysql = new AssetTreeItem({
      id: 'mysql-1',
      name: 'mysql-1',
      address: 'db.example.com',
      platform: 'MySQL',
      category: 'database',
      type: 'mysql',
      zoneName: '',
      nodePath: [],
      protocolNames: ['ssh'],
      bastionId: 'b1', raw: {}
    });

    expect(getAssetOpenKind(mysql.asset)).toBe('mysql');
    expect(mysql.contextValue).toBe('jumpserverMysqlAsset');
  });

  it('renders JumpServer node tree first, then attaches synced assets to matching nodes', async () => {
    const provider = new JumpServerTreeProvider({
      listBastions: async () => [b1Bastion],
      listCachedAssetNodes: async () => [
        { id: 'node-default', name: 'DEFAULT', path: ['DEFAULT'], assetIds: [], bastionId: 'b1', raw: {} },
        { id: 'node-prod', name: 'PROD', path: ['DEFAULT', 'PROD'], assetIds: [], bastionId: 'b1', raw: {} },
        { id: 'node-offline-prod', name: 'offline-prod', path: ['DEFAULT', 'PROD', 'offline-prod'], assetIds: [], bastionId: 'b1', raw: {} },
        { id: 'node-middleware', name: 'Middleware', path: ['DEFAULT', 'PROD', 'offline-prod', 'Middleware'], assetIds: ['asset-1'], bastionId: 'b1', raw: {} }
      ],
      listCachedAssets: async () => [
        { id: 'asset-1', name: 'gateway02', address: '11.0.139.162', platform: 'Linux', category: 'host', type: 'server', zoneName: 'Middleware', nodePath: ['Middleware'], protocolNames: ['ssh'], bastionId: 'b1', raw: {} }
      ]
    });

    const [bastionRoot] = await provider.getChildren();
    const [root] = await provider.getChildren(bastionRoot);
    const [prod] = await provider.getChildren(root as GroupTreeItem);
    const [offlineProd] = await provider.getChildren(prod as GroupTreeItem);
    const [middleware] = await provider.getChildren(offlineProd as GroupTreeItem);
    const middlewareChildren = await provider.getChildren(middleware as GroupTreeItem);

    expect(root.label).toBe('DEFAULT');
    expect(prod.label).toBe('PROD');
    expect(offlineProd.label).toBe('offline-prod');
    expect(middleware.label).toBe('Middleware');
    expect(middlewareChildren[0]).toBeInstanceOf(AssetTreeItem);
    expect((middlewareChildren[0] as AssetTreeItem).asset.id).toBe('asset-1');
  });

  it('uses synced asset nodePath to restore hierarchy when cached JumpServer nodes are flat', async () => {
    const provider = new JumpServerTreeProvider({
      listBastions: async () => [b1Bastion],
      listCachedAssetNodes: async () => [
        { id: 'node-default', name: 'DEFAULT', path: ['DEFAULT'], assetIds: [], bastionId: 'b1', raw: {} },
        { id: 'node-prod', name: 'PROD', path: ['PROD'], assetIds: [], bastionId: 'b1', raw: {} },
        { id: 'node-service', name: 'service', path: ['service'], assetIds: ['asset-1'], bastionId: 'b1', raw: {} }
      ],
      listCachedAssets: async () => [
        { id: 'asset-1', name: 'gateway02', address: '11.0.139.162', platform: 'Linux', category: 'host', type: 'server', zoneName: 'service', nodePath: ['DEFAULT', 'PROD', 'service'], protocolNames: ['ssh'], bastionId: 'b1', raw: {} }
      ]
    });

    const [bastionRoot] = await provider.getChildren();
    const roots = await provider.getChildren(bastionRoot);
    const defaultRoot = roots.find((item) => item.label === 'DEFAULT') as GroupTreeItem;
    const prod = (await provider.getChildren(defaultRoot)).find((item) => item.label === 'PROD') as GroupTreeItem;
    const service = (await provider.getChildren(prod)).find((item) => item.label === 'service') as GroupTreeItem;
    const serviceChildren = await provider.getChildren(service);

    expect(roots.map((item) => item.label)).toEqual(['DEFAULT']);
    expect(prod.path).toEqual(['DEFAULT', 'PROD']);
    expect(service.path).toEqual(['DEFAULT', 'PROD', 'service']);
    expect(serviceChildren[0]).toBeInstanceOf(AssetTreeItem);
    expect((serviceChildren[0] as AssetTreeItem).asset.id).toBe('asset-1');
  });

  it('caches tree index across group expansions until refresh is called', async () => {
    const listBastions = vi.fn(async () => [b1Bastion]);
    const listCachedAssets = vi.fn(async () => assets);
    const listCachedAssetNodes = vi.fn(async () => []);
    const listAssetTrustOverrides = vi.fn(async () => ({}));
    const provider = new JumpServerTreeProvider({
      listBastions,
      listCachedAssets,
      listCachedAssetNodes,
      listAssetTrustOverrides
    });

    const [bastionRoot] = await provider.getChildren();
    const groups = await provider.getChildren(bastionRoot);
    const production = groups.find((item) => item.label === 'Production') as GroupTreeItem;
    const prodChildren = await provider.getChildren(production);
    const network = prodChildren.find((item) => item.label === 'Network') as GroupTreeItem;
    const networkChildren = await provider.getChildren(network);
    const gateway = networkChildren.find((item) => item.label === 'Gateway') as GroupTreeItem;
    const gatewayChildren = await provider.getChildren(gateway);

    expect((gatewayChildren[0] as AssetTreeItem).asset.id).toBe('asset-5');
    expect(listCachedAssets).toHaveBeenCalledTimes(1);
    expect(listCachedAssetNodes).toHaveBeenCalledTimes(1);
    expect(listAssetTrustOverrides).toHaveBeenCalledTimes(1);

    provider.refresh();
    await provider.getChildren(bastionRoot);
    expect(listCachedAssets).toHaveBeenCalledTimes(2);
    expect(listCachedAssetNodes).toHaveBeenCalledTimes(2);
  });

  it('refreshes the root list when a new bastion is added', async () => {
    const secondBastion = { ...b1Bastion, id: 'b2', name: 'New JMS' };
    let bastions = [b1Bastion];
    const provider = new JumpServerTreeProvider({
      listBastions: async () => bastions,
      listCachedAssets: async () => [],
      listCachedAssetNodes: async () => [],
      listAssetTrustOverrides: async () => ({})
    });
    const rootEvents: unknown[] = [];
    provider.onDidChangeTreeData((event) => rootEvents.push(event));
    await provider.getChildren();

    bastions = [b1Bastion, secondBastion];
    await provider.refreshBastion('b2');

    expect(rootEvents).toEqual([undefined]);
  });

  it('refreshes only the target bastion index', async () => {
    const secondBastion = { ...b1Bastion, id: 'b2', name: 'Test JMS' };
    const calls = new Map<string, number>();
    const count = (bastionId?: string) => {
      if (bastionId) {
        calls.set(bastionId, (calls.get(bastionId) ?? 0) + 1);
      }
      return [];
    };
    const provider = new JumpServerTreeProvider({
      listBastions: async () => [b1Bastion, secondBastion],
      listCachedAssets: async (bastionId?: string) => count(bastionId),
      listCachedAssetNodes: async (bastionId?: string) => {
        count(bastionId);
        return [];
      },
      listAssetTrustOverrides: async () => ({})
    });

    const [firstBastion, secondBastionItem] = await provider.getChildren();
    await provider.getChildren(firstBastion);
    await provider.getChildren(secondBastionItem);
    expect(calls.get('b1')).toBe(2);
    expect(calls.get('b2')).toBe(2);

    await provider.refreshBastion('b1');
    await provider.getChildren(firstBastion);
    await provider.getChildren(secondBastionItem);

    expect(calls.get('b1')).toBe(4);
    expect(calls.get('b2')).toBe(2);
  });
});
