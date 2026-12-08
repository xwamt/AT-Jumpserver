import type { CachedJumpServerAsset, CachedJumpServerNode } from '../config/schema';
import { log } from '../utils/logger';
import { JumpServerApiError } from './apiError';
import {
  assetPathsFromNodes,
  extractAssetTreeNodes,
  normalizeJumpServerAsset,
  type AssetPathMap
} from './assetNormalizer';
import {
  buildSelfAssetListPath,
  pageSignature,
  rewritePaginationRef,
  throttleWaitMs
} from './pagination';

interface ListPage {
  results?: unknown[];
  items?: unknown[];
  data?: unknown[];
  count?: number;
  total?: number;
  next?: string | null;
}

export interface JumpServerAssetInventory {
  assets: CachedJumpServerAsset[];
  /** What JumpServer says it has, even when a cap stopped the sync short. */
  total: number;
  /** True when a safety cap stopped paging before the end. */
  truncated: boolean;
}

/** JumpServer's own DRF default; large enough that most bastions need 1-2 pages. */
export const ASSET_PAGE_SIZE = 200;
/**
 * Ceiling on what one refresh will pull. It exists so a malformed `count`
 * cannot make the extension page forever, not because 10k is a supported
 * deployment size.
 */
export const MAX_SYNCED_ASSETS = 10_000;
/** Parallel page fetches. Enough to hide latency, gentle enough for a bastion. */
export const ASSET_PAGE_CONCURRENCY = 4;
/** Initial listing try plus two retries after HTTP 429. */
const LISTING_RETRY_LIMIT = 3;

/**
 * The narrow slice of `JumpServerClient` asset synchronization needs. Declared
 * structurally so this module never has to import the client that owns it.
 */
export interface JumpServerAssetSyncHost {
  readonly baseUrl: string;
  ensureAuthToken(): Promise<string>;
  authenticatedRequest(
    pathOrUrl: string,
    init?: RequestInit,
    budget?: 'request' | 'listing'
  ): Promise<Response>;
  sleep(ms: number): Promise<void>;
}

/**
 * Pagination, throttling and tree-path normalization for JumpServer's asset
 * inventory. Kept out of the client facade so the paging state machine is
 * reviewable on its own and the facade stays a thin API surface.
 */
export class JumpServerAssetSync {
  constructor(private readonly host: JumpServerAssetSyncHost) {}

  async listAssets(input: {
    limit: number;
    offset: number;
    treePaths?: AssetPathMap;
  }): Promise<CachedJumpServerAsset[]> {
    const page = await this.fetchAssetPage(input.limit, input.offset);
    // all-with-assets/tree/ is the heaviest endpoint JumpServer exposes; a
    // caller that already holds the nodes must be able to say so.
    const treePaths = input.treePaths ?? await this.safeListAssetTreePaths();
    return this.toAssets(page.records, treePaths);
  }

  /**
   * Every asset the account can see, not just the first page.
   *
   * A bastion with more than one page of assets is the normal case, and a
   * single hard-coded page silently hid the rest from both the tree view and
   * the MCP cache.
   */
  async listAllAssets(input: {
    pageSize?: number;
    maxAssets?: number;
    concurrency?: number;
    treePaths?: AssetPathMap;
  } = {}): Promise<JumpServerAssetInventory> {
    const pageSize = boundedCount(input.pageSize, ASSET_PAGE_SIZE);
    const maxAssets = boundedCount(input.maxAssets, MAX_SYNCED_ASSETS);
    const concurrency = boundedCount(input.concurrency, ASSET_PAGE_CONCURRENCY);
    // Authenticate first so the two independent calls below cannot each decide
    // the token is missing and post the credentials twice.
    await this.host.ensureAuthToken();
    const [first, treePaths] = await Promise.all([
      this.fetchAssetPage(pageSize, 0),
      input.treePaths ? Promise.resolve(input.treePaths) : this.safeListAssetTreePaths()
    ]);
    const records = [...first.records];
    let pages = 1;
    const seen = new Set<string>([pageSignature(first.records)]);

    if (typeof first.total !== 'number') {
      if (typeof first.next === 'string' && first.next.length > 0) {
        // No count to plan offsets against, but the server names the next
        // page, so walk the links serially.
        let nextRef: string | null = first.next;
        while (nextRef && records.length < maxAssets) {
          const page = await this.fetchAssetPageFromPath(rewritePaginationRef(this.host.baseUrl, nextRef));
          pages += 1;
          if (page.records.length === 0) {
            break;
          }
          const signature = pageSignature(page.records);
          if (seen.has(signature)) {
            break;
          }
          seen.add(signature);
          records.push(...page.records);
          nextRef = typeof page.next === 'string' && page.next.length > 0 ? page.next : null;
        }
      } else {
        // A bare array carries no count to plan against, so walk forward until
        // a page comes back short. The cap is the only other stop condition.
        let lastPageSize = first.records.length;
        for (let offset = pageSize; lastPageSize === pageSize && records.length < maxAssets; offset += pageSize) {
          const page = await this.fetchAssetPage(pageSize, offset);
          pages += 1;
          if (page.records.length === 0) {
            break;
          }
          const signature = pageSignature(page.records);
          if (seen.has(signature)) {
            break;
          }
          seen.add(signature);
          records.push(...page.records);
          lastPageSize = page.records.length;
        }
      }
    } else {
      // A known count makes every remaining offset computable up front, so the
      // pages can be fetched concurrently even when `next` is also set.
      const wanted = Math.min(first.total, maxAssets);
      const offsets: number[] = [];
      for (let offset = pageSize; offset < wanted; offset += pageSize) {
        offsets.push(offset);
      }
      let stop = false;
      for (let index = 0; index < offsets.length && !stop; index += concurrency) {
        const batch = await Promise.all(
          offsets.slice(index, index + concurrency).map((offset) => this.fetchAssetPage(pageSize, offset))
        );
        for (const page of batch) {
          pages += 1;
          if (page.records.length === 0) {
            stop = true;
            break;
          }
          const signature = pageSignature(page.records);
          if (seen.has(signature)) {
            stop = true;
            break;
          }
          seen.add(signature);
          records.push(...page.records);
        }
      }
    }

    // Concurrent pages over a shifting result set can repeat a row.
    const assets = dedupeAssetsById(this.toAssets(records, treePaths)).slice(0, maxAssets);
    const total = Math.max(first.total ?? assets.length, assets.length);
    const truncated = assets.length < total;
    // A short asset list is the failure users report, and the page count is what
    // separates "the bastion only has these" from "the sync stopped early".
    log.info(
      `asset sync walked ${pages} page(s): ${assets.length} of ${total} asset(s)` +
        (truncated ? ' (cache cap reached)' : '')
    );
    return { assets, total, truncated };
  }

  async listAssetTreePaths(): Promise<AssetPathMap> {
    return assetPathsFromNodes(await this.listAssetNodes());
  }

  async listAssetNodes(): Promise<CachedJumpServerNode[]> {
    await this.host.ensureAuthToken();
    const response = await this.host.authenticatedRequest(
      '/api/v1/perms/users/self/nodes/all-with-assets/tree/',
      {},
      'listing'
    );
    return extractAssetTreeNodes(await response.json());
  }

  async getPaginated(path: string): Promise<unknown[]> {
    const first = await this.fetchListPage(path);
    const records = [...first.records];
    const seen = new Set<string>([pageSignature(first.records)]);

    if (typeof first.next === 'string' && first.next.length > 0) {
      let nextRef: string | null = first.next;
      while (nextRef) {
        const page = await this.fetchListPage(rewritePaginationRef(this.host.baseUrl, nextRef));
        if (page.records.length === 0) {
          break;
        }
        const signature = pageSignature(page.records);
        if (seen.has(signature)) {
          break;
        }
        seen.add(signature);
        records.push(...page.records);
        nextRef = typeof page.next === 'string' && page.next.length > 0 ? page.next : null;
      }
    } else if (first.total !== undefined && first.records.length > 0) {
      const pageSize = first.records.length;
      for (let offset = pageSize; offset < first.total; offset += pageSize) {
        const page = await this.fetchListPage(appendLimitOffset(path, pageSize, offset));
        if (page.records.length === 0) {
          break;
        }
        const signature = pageSignature(page.records);
        if (seen.has(signature)) {
          break;
        }
        seen.add(signature);
        records.push(...page.records);
      }
    }
    return records;
  }

  private async fetchAssetPage(limit: number, offset: number): Promise<{
    records: unknown[];
    total?: number;
    next?: string | null;
  }> {
    return this.fetchAssetPageFromPath(buildSelfAssetListPath(limit, offset));
  }

  private async fetchListPage(pathOrUrl: string): Promise<{
    records: unknown[];
    total?: number;
    next?: string | null;
  }> {
    const response = await this.host.authenticatedRequest(pathOrUrl, {}, 'listing');
    const body = await response.json() as ListPage | unknown[];
    return { records: listPageRecords(body), total: listPageTotal(body), next: listPageNext(body) };
  }

  private async fetchAssetPageFromPath(pathOrUrl: string): Promise<{
    records: unknown[];
    total?: number;
    next?: string | null;
  }> {
    await this.host.ensureAuthToken();
    let lastError: unknown;
    for (let attempt = 1; attempt <= LISTING_RETRY_LIMIT; attempt += 1) {
      try {
        const response = await this.host.authenticatedRequest(pathOrUrl, {}, 'listing');
        const body = await response.json() as ListPage | unknown[];
        return { records: listPageRecords(body), total: listPageTotal(body), next: listPageNext(body) };
      } catch (error) {
        lastError = error;
        if (attempt < LISTING_RETRY_LIMIT && error instanceof JumpServerApiError && error.reason === 'throttled') {
          await this.host.sleep(throttleWaitMs(error.message, error.details));
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  private toAssets(records: unknown[], treePaths: AssetPathMap): CachedJumpServerAsset[] {
    return records
      .filter((item): item is Record<string, any> => Boolean(item && typeof item === 'object'))
      .map((item) => normalizeJumpServerAsset(item))
      .map((asset) => this.applyTreePath(asset, treePaths));
  }

  private async safeListAssetTreePaths(): Promise<AssetPathMap> {
    try {
      return await this.listAssetTreePaths();
    } catch {
      return new Map();
    }
  }

  private applyTreePath(asset: CachedJumpServerAsset, treePaths: AssetPathMap): CachedJumpServerAsset {
    const nodePath = treePaths.get(asset.id);
    if (!nodePath || nodePath.length === 0) {
      return asset;
    }
    return {
      ...asset,
      nodePath,
      zoneName: asset.zoneName || nodePath.at(-1) || ''
    };
  }
}

function appendLimitOffset(path: string, limit: number, offset: number): string {
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}limit=${limit}&offset=${offset}`;
}

function listPageRecords(body: ListPage | unknown[]): unknown[] {
  if (Array.isArray(body)) {
    return body;
  }
  for (const candidate of [body.results, body.items, body.data]) {
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }
  return [];
}

function listPageTotal(body: ListPage | unknown[]): number | undefined {
  if (Array.isArray(body)) {
    return undefined;
  }
  for (const candidate of [body.count, body.total]) {
    if (Number.isInteger(candidate) && (candidate as number) >= 0) {
      return candidate;
    }
  }
  return undefined;
}

function listPageNext(body: ListPage | unknown[]): string | null | undefined {
  if (Array.isArray(body)) {
    return undefined;
  }
  if (typeof body.next === 'string' && body.next.length > 0) {
    return body.next;
  }
  if (body.next === null) {
    return null;
  }
  return undefined;
}

function dedupeAssetsById(assets: CachedJumpServerAsset[]): CachedJumpServerAsset[] {
  const seen = new Set<string>();
  return assets.filter((asset) => {
    if (!asset.id) {
      return true;
    }
    if (seen.has(asset.id)) {
      return false;
    }
    seen.add(asset.id);
    return true;
  });
}

function boundedCount(value: number | undefined, fallback: number): number {
  return Number.isInteger(value) && (value as number) > 0 ? value as number : fallback;
}
