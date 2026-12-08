export type JumpServerAuthMode = 'password' | 'accessKey';

export interface JumpServerSettingsWithPassword {
  baseUrl: string;
  orgId: string;
  username: string;
  password: string;
  verifyTls: boolean;
  /** Defaults to `password`; `accessKey` signs REST calls with the secret below. */
  authMode?: JumpServerAuthMode;
  accessKeyId?: string;
  /** Access Key Secret. Only ever sourced from SecretStorage, never persisted here. */
  accessKeySecret?: string;
}

export interface JumpServerEndpoint {
  host?: string;
  https_port?: number;
  http_port?: number;
}

export type JumpServerConnectionProtocol = 'ssh' | 'mysql' | 'redis' | 'sftp' | 'rdp' | (string & {});

export const JUMPSERVER_ALIAS_ACCOUNTS = ['@USER', '@INPUT', '@ANON', '@ALL', '@SPEC'] as const;
export type JumpServerAliasAccount = typeof JUMPSERVER_ALIAS_ACCOUNTS[number];

export interface JumpServerManagedAccountRef {
  kind: 'managed';
  id: string;
  alias?: string;
  username: string;
  hasSecret?: boolean;
}

export interface JumpServerAliasAccountRef {
  kind: 'alias';
  alias: JumpServerAliasAccount;
  id?: string;
  username?: string;
  hasSecret?: boolean;
  inputUsername?: string;
  inputSecret?: string;
}

export type JumpServerAccountRef =
  | JumpServerManagedAccountRef
  | JumpServerAliasAccountRef
  | { id: string; alias?: string; username: string; hasSecret?: boolean; kind?: 'managed' };

/**
 * Stable identity for an account across the terminal and every lazily created
 * SFTP session. Kept free of `vscode` so protocol modules can share it.
 */
export function accountRefKey(account: JumpServerAccountRef): string {
  return account.kind === 'alias' ? `alias:${account.alias}` : `managed:${account.id}`;
}

export type TerminalConnectionState = 'connecting' | 'connected' | 'disconnected';

export interface TerminalEvents {
  output(data: Buffer): void;
  status(message: string, state?: TerminalConnectionState): void;
  error(error: unknown): void;
}

export interface KokoControlMessage {
  id?: string;
  type?: string;
  data?: unknown;
}
