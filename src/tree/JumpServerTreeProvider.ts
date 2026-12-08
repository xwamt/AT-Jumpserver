import * as vscode from 'vscode';
import { assetTrustKey, type CachedJumpServerAsset, type CachedJumpServerNode, type JumpServerBastion } from '../config/schema';
import { BastionTreeItem, EmptyBastionTreeItem } from './BastionTreeItem';
import { AssetTreeItem, GroupTreeItem } from './TreeItems';
import { t } from '../i18n/t';

export type JumpServerTreeElement = BastionTreeItem | EmptyBastionTreeItem | GroupTreeItem | AssetTreeItem;

export interface JumpServerAssetSource {
  listBastions(): Promise<JumpServerBastion[]>;
  listCachedAssets(bastionId?: string): Promise<CachedJumpServerAsset[]>;
  listCachedAssetNodes?(bastionId?: string): Promise<CachedJumpServerNode[]>;
  listAssetTrustOverrides?(): Promise<Record<string, 'policy' | 'full'>>;
}

interface BastionTreeIndex {
  childGroupPathsByParentKey: Map<string, string[][]>;
  assetsByParentKey: Map<string, CachedJumpServerAsset[]>;
}

export class JumpServerTreeProvider implements vscode.TreeDataProvider<JumpServerTreeElement> {
  private readonly changed = new vscode.EventEmitter<JumpServerTreeElement | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  /** Indices are built per bastion so refreshing one does not rebuild all. */
  private readonly bastionIndexes = new Map<string, Promise<BastionTreeIndex>>();
  private readonly knownBastionItems = new Map<string, BastionTreeItem>();
  private trustOverlayPromise: Promise<Record<string, 'policy' | 'full'>> | undefined;

  constructor(private readonly source: JumpServerAssetSource) {}

  refresh(): void {
    this.bastionIndexes.clear();
    this.knownBastionItems.clear();
    this.trustOverlayPromise = undefined;
    this.changed.fire(undefined);
  }

  /**
   * Refresh a single bastion's subtree. Other bastions keep their built index
   * and receive no change event, so a large multi-bastion deployment does not
   * redraw every asset tree when one refresh finishes.
   */
  async refreshBastion(bastionId: string): Promise<void> {
    this.bastionIndexes.delete(bastionId);
    const bastion = (await this.source.listBastions()).find((item) => item.id === bastionId);
    const known = this.knownBastionItems.get(bastionId);
    // VS Code ignores a change event for a tree item that has never been
    // rendered. A newly added (or renamed/reordered) bastion therefore needs a
    // root refresh; only an unchanged item can be refreshed in place.
    if (bastion && known && known.bastion.name === bastion.name && known.bastion.baseUrl === bastion.baseUrl) {
      this.changed.fire(known);
      return;
    }
    this.changed.fire(undefined);
  }

  getTreeItem(element: JumpServerTreeElement): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: JumpServerTreeElement): Promise<JumpServerTreeElement[]> {
    if (!element) {
      const bastions = await this.source.listBastions();
      this.knownBastionItems.clear();
      if (bastions.length === 0) {
        return [new EmptyBastionTreeItem()];
      }
      const items = [...bastions]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((bastion) => new BastionTreeItem(bastion));
      for (const item of items) {
        this.knownBastionItems.set(item.bastion.id, item);
      }
      return items;
    }
    if (element instanceof AssetTreeItem || element instanceof EmptyBastionTreeItem) {
      return [];
    }
    const bastionId = element instanceof BastionTreeItem ? element.bastion.id : element.bastionId;
    const index = await this.getBastionIndex(bastionId);
    if (!index) {
      return [];
    }
    const trustOverlay = await this.getTrustOverlay();
    const parentKey = pathKey(element instanceof GroupTreeItem ? element.path : []);
    const childGroups = (index.childGroupPathsByParentKey.get(parentKey) ?? [])
      .map((path) => new GroupTreeItem(path, bastionId));
    const childAssets = (index.assetsByParentKey.get(parentKey) ?? [])
      .map((asset) => this.assetItem(asset, trustOverlay));
    return [...childGroups, ...childAssets];
  }

  private getBastionIndex(bastionId: string): Promise<BastionTreeIndex> {
    let promise = this.bastionIndexes.get(bastionId);
    if (!promise) {
      promise = this.buildBastionIndex(bastionId).catch((error) => {
        this.bastionIndexes.delete(bastionId);
        throw error;
      });
      this.bastionIndexes.set(bastionId, promise);
    }
    return promise;
  }

  private getTrustOverlay(): Promise<Record<string, 'policy' | 'full'>> {
    this.trustOverlayPromise ??= Promise.resolve(
      this.source.listAssetTrustOverrides?.() ?? {}
    ).catch((error) => {
      this.trustOverlayPromise = undefined;
      throw error;
    });
    return this.trustOverlayPromise;
  }

  private async buildBastionIndex(bastionId: string): Promise<BastionTreeIndex> {
    const [allNodes, allAssets] = await Promise.all([
      this.source.listCachedAssetNodes?.(bastionId) ?? Promise.resolve([]),
      this.source.listCachedAssets(bastionId)
    ]);
    // Sources are allowed to hand back more than the requested bastion (older
    // test doubles ignore the argument); the index is still per bastion.
    const nodes = allNodes.filter((node) => node.bastionId === bastionId);
    const assets = allAssets.filter((asset) => asset.bastionId === bastionId);
    return nodes.length > 0
      ? this.buildNodeIndex(nodes, assets)
      : this.buildGroupIndex(assets);
  }

  private assetItem(asset: CachedJumpServerAsset, trustOverlay: Record<string, 'policy' | 'full'>): AssetTreeItem {
    return new AssetTreeItem(asset, trustOverlay[assetTrustKey(asset.bastionId, asset.id)] ?? 'none');
  }

  private groupPath(asset: CachedJumpServerAsset): string[] {
    if (asset.nodePath.length > 0) {
      return asset.nodePath;
    }
    if (asset.zoneName.trim()) {
      return [asset.zoneName.trim()];
    }
    return [t('Default')];
  }

  private buildGroupIndex(assets: CachedJumpServerAsset[]): BastionTreeIndex {
    const childGroupMapByParentKey = new Map<string, Map<string, string[]>>();
    const assetsByParentKey = new Map<string, CachedJumpServerAsset[]>();

    for (const asset of assets) {
      const groupPath = this.groupPath(asset);
      for (let index = 0; index < groupPath.length; index += 1) {
        const parent = pathKey(groupPath.slice(0, index));
        const child = groupPath.slice(0, index + 1);
        let childMap = childGroupMapByParentKey.get(parent);
        if (!childMap) {
          childMap = new Map();
          childGroupMapByParentKey.set(parent, childMap);
        }
        childMap.set(pathKey(child), child);
      }
      const key = pathKey(groupPath);
      let assetBucket = assetsByParentKey.get(key);
      if (!assetBucket) {
        assetBucket = [];
        assetsByParentKey.set(key, assetBucket);
      }
      assetBucket.push(asset);
    }

    const childGroupPathsByParentKey = new Map<string, string[][]>();
    for (const [parent, childMap] of childGroupMapByParentKey) {
      childGroupPathsByParentKey.set(
        parent,
        Array.from(childMap.values()).sort((a, b) => (a.at(-1) || '').localeCompare(b.at(-1) || ''))
      );
    }
    for (const bucket of assetsByParentKey.values()) {
      bucket.sort((a, b) => a.name.localeCompare(b.name));
    }

    return { childGroupPathsByParentKey, assetsByParentKey };
  }

  private buildNodeIndex(nodes: CachedJumpServerNode[], assets: CachedJumpServerAsset[]): BastionTreeIndex {
    const nodePaths = this.normalizedNodePaths(nodes, assets);
    const childGroupPathsByParentKey = new Map<string, string[][]>();
    for (const path of nodePaths.values()) {
      const parent = pathKey(path.slice(0, -1));
      let bucket = childGroupPathsByParentKey.get(parent);
      if (!bucket) {
        bucket = [];
        childGroupPathsByParentKey.set(parent, bucket);
      }
      bucket.push(path);
    }
    for (const bucket of childGroupPathsByParentKey.values()) {
      bucket.sort((a, b) => (a.at(-1) || '').localeCompare(b.at(-1) || ''));
    }

    const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
    const firstNodeAssetIdsByPathKey = new Map<string, string[]>();
    for (const node of nodes) {
      const key = pathKey(node.path);
      if (!firstNodeAssetIdsByPathKey.has(key)) {
        firstNodeAssetIdsByPathKey.set(key, node.assetIds);
      }
    }

    const assetSetsByParentKey = new Map<string, Set<CachedJumpServerAsset>>();
    const addAsset = (key: string, asset: CachedJumpServerAsset) => {
      let set = assetSetsByParentKey.get(key);
      if (!set) {
        set = new Set();
        assetSetsByParentKey.set(key, set);
      }
      set.add(asset);
    };

    for (const asset of assets) {
      addAsset(pathKey(asset.nodePath), asset);
    }
    for (const [key, assetIds] of firstNodeAssetIdsByPathKey) {
      for (const assetId of assetIds) {
        const asset = assetsById.get(assetId);
        if (asset) {
          addAsset(key, asset);
        }
      }
    }

    const assetsByParentKey = new Map<string, CachedJumpServerAsset[]>();
    for (const [key, set] of assetSetsByParentKey) {
      assetsByParentKey.set(
        key,
        Array.from(set).sort((a, b) => a.name.localeCompare(b.name))
      );
    }

    return { childGroupPathsByParentKey, assetsByParentKey };
  }

  private normalizedNodePaths(nodes: CachedJumpServerNode[], assets: CachedJumpServerAsset[]): Map<string, string[]> {
    const paths = new Map<string, string[]>();
    const hasNestedNodePaths = nodes.some((node) => node.path.length > 1);
    const assetNodePaths = assets.map((asset) => asset.nodePath).filter((path) => path.length > 0);
    const assetRootNames = new Set(assetNodePaths.map((path) => path[0]));
    for (const node of nodes) {
      if (hasNestedNodePaths || node.path.length > 1 || assetNodePaths.length === 0 || assetRootNames.has(node.path[0])) {
        paths.set(pathKey(node.path), node.path);
      }
    }
    if (hasNestedNodePaths) {
      return paths;
    }
    for (const asset of assets) {
      for (let index = 1; index <= asset.nodePath.length; index += 1) {
        const path = asset.nodePath.slice(0, index);
        paths.set(pathKey(path), path);
      }
    }
    return paths;
  }
}

function pathKey(path: string[]): string {
  return path.join('\0');
}
