export const GLOBAL_ORG_ID = '00000000-0000-0000-0000-000000000000';
export const DEFAULT_ORG_ID = '00000000-0000-0000-0000-000000000002';
export const RESERVED_INTERNAL_ORG_ID = '00000000-0000-0000-0000-000000000004';

export interface JumpServerOrg {
  id: string;
  name: string;
  source?: 'api' | 'env' | 'reserved_auto_select';
}

export function isReservedAutoSelectSet(ids: Iterable<string>): boolean {
  const set = new Set([...ids].filter(Boolean));
  if (set.size === 1 && set.has(DEFAULT_ORG_ID)) {
    return true;
  }
  return set.size === 2 && set.has(DEFAULT_ORG_ID) && set.has(RESERVED_INTERNAL_ORG_ID);
}

export function normalizeJumpServerOrgs(records: unknown[]): JumpServerOrg[] {
  const orgs: JumpServerOrg[] = [];
  for (const item of records) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const id = (item as { id?: unknown }).id;
    if (!id) {
      continue;
    }
    const name = (item as { name?: unknown }).name;
    orgs.push({ id: String(id), name: String(name || id) });
  }
  return orgs;
}

export function extractAccessibleOrgsFromProfile(profile: Record<string, unknown>): JumpServerOrg[] {
  for (const field of ['workbench_orgs', 'console_orgs', 'audit_orgs'] as const) {
    const raw = profile[field];
    if (!Array.isArray(raw)) {
      continue;
    }
    const normalized = normalizeJumpServerOrgs(raw);
    if (normalized.length === 0) {
      continue;
    }
    const nonRootIds = new Set(
      raw
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .filter((item) => item.is_root !== true && String(item.id ?? '') !== GLOBAL_ORG_ID)
        .map((item) => String(item.id ?? ''))
        .filter(Boolean)
    );
    const nonRoot = normalized.filter((org) => nonRootIds.has(org.id));
    return nonRoot.length > 0 ? nonRoot : normalized;
  }
  return [];
}
