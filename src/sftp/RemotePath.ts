export function joinRemotePath(parent: string, child: string): string {
  const cleanParent = parent === '/' ? '' : parent.replace(/\/+$/, '');
  const cleanChild = child.replace(/^\/+/, '');
  return `${cleanParent}/${cleanChild}` || '/';
}

export function dirname(path: string): string {
  const normalized = path.replace(/\/+$/, '');
  const index = normalized.lastIndexOf('/');
  return index <= 0 ? '/' : normalized.slice(0, index);
}

export function remoteBasename(path: string): string {
  return path.split('/').filter(Boolean).pop() || 'remote-file';
}

/**
 * One path component that is safe on every filesystem this extension runs on.
 * Shared by the edit cache and the preview cache so a `connectionKey` and a
 * remote path are sanitized identically in both.
 */
export function safePathSegment(value: string): string {
  return remoteBasename(value)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+/, '_')
    .replace(/[. ]+$/g, '') || 'remote-file';
}
