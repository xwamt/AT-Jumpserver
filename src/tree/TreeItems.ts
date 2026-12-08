import * as vscode from 'vscode';
import type { AssetCommandTrust, CachedJumpServerAsset } from '../config/schema';
import { connectionKindLabel, getAssetConnectionKind, isDatabaseAsset, type JumpServerConnectionKind } from '../jumpserver/connectionTypes';
import { t } from '../i18n/t';

export class GroupTreeItem extends vscode.TreeItem {
  readonly contextValue = 'jumpserverGroup';

  constructor(
    readonly path: string[],
    readonly bastionId: string,
    collapsibleState = vscode.TreeItemCollapsibleState.Collapsed
  ) {
    super(path.at(-1) || t('Default'), collapsibleState);
    this.label = path.at(-1) || t('Default');
    this.id = `group:${bastionId}/${path.join('/')}`;
    this.iconPath = new vscode.ThemeIcon('folder');
  }
}

export class AssetTreeItem extends vscode.TreeItem {
  constructor(readonly asset: CachedJumpServerAsset, readonly trust: AssetCommandTrust = 'none') {
    super(asset.name, vscode.TreeItemCollapsibleState.None);
    const openKind = getAssetOpenKind(asset);
    const connKind = getAssetConnectionKind(asset);
    this.id = `asset:${asset.bastionId}/${asset.id}`;
    this.label = asset.name;
    this.contextValue = contextValueForKind(openKind);
    this.iconPath = iconForAssetKind(openKind);
    this.description = decorateDescription(assetDescription(asset, connKind), trust);
    const kindSuffix = openKind === 'ssh' || openKind === 'unsupported'
      ? ''
      : ` - ${connectionKindLabel(connKind)}`;
    this.tooltip = `${asset.name}${asset.address ? ` (${asset.address})` : ''}${kindSuffix}\n${t('Agent command trust')}: ${trustLabel(trust)}`;
    this.command = {
      command: 'jumpserverManager.connect',
      title: t('Connect'),
      arguments: [this]
    };
  }
}

function trustLabel(trust: AssetCommandTrust): string {
  if (trust === 'policy') {
    return t('Limited trust');
  }
  if (trust === 'full') {
    return t('Full trust');
  }
  return t('Untrusted');
}

/** The default level stays undecorated so the tree gains no noise (design D10). */
function decorateDescription(base: string, trust: AssetCommandTrust): string {
  if (trust === 'none') {
    return base;
  }
  const label = trustLabel(trust);
  return base ? `${base} · ${label}` : label;
}

export type AssetOpenKind = 'ssh' | 'mysql' | 'redis' | 'k8s' | 'telnet' | 'unsupported';

export function getAssetOpenKind(asset: CachedJumpServerAsset): AssetOpenKind {
  const kind = getAssetConnectionKind(asset);
  if (kind === 'mysql' || kind === 'mariadb') {
    return 'mysql';
  }
  if (kind === 'redis') {
    return 'redis';
  }
  if (kind === 'ssh') {
    return 'ssh';
  }
  if (kind === 'k8s' || kind === 'kubernetes') {
    return 'k8s';
  }
  if (kind === 'telnet') {
    return 'telnet';
  }
  return 'unsupported';
}

function iconForAssetKind(kind: AssetOpenKind): vscode.ThemeIcon {
  if (kind === 'mysql' || kind === 'redis') {
    return new vscode.ThemeIcon('database');
  }
  if (kind === 'k8s') {
    return new vscode.ThemeIcon('symbol-namespace');
  }
  if (kind === 'ssh' || kind === 'telnet') {
    return new vscode.ThemeIcon('terminal');
  }
  return new vscode.ThemeIcon('circle-slash');
}

function contextValueForKind(kind: AssetOpenKind): string {
  if (kind === 'mysql') {
    return 'jumpserverMysqlAsset';
  }
  if (kind === 'redis') {
    return 'jumpserverRedisAsset';
  }
  if (kind === 'ssh') {
    return 'jumpserverAsset';
  }
  if (kind === 'k8s') {
    return 'jumpserverK8sAsset';
  }
  if (kind === 'telnet') {
    return 'jumpserverTelnetAsset';
  }
  return 'jumpserverUnsupportedAsset';
}

function assetDescription(asset: CachedJumpServerAsset, kind: JumpServerConnectionKind): string {
  const base = asset.address || asset.platform || (isDatabaseAsset(asset) ? asset.type : '');
  if (kind === 'mysql') {
    return base ? `${base} - MySQL` : 'MySQL';
  }
  if (kind === 'redis') {
    return base ? `${base} - Redis` : 'Redis';
  }
  if (kind && kind !== 'ssh' && kind !== 'unsupported') {
    return base ? `${base} - ${connectionKindLabel(kind)}` : connectionKindLabel(kind);
  }
  return base;
}