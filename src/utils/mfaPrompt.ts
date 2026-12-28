import * as vscode from 'vscode';
import { t } from '../i18n/t';

let mfaPromptQueue: Promise<unknown> = Promise.resolve();

/**
 * Builds a serialized VS Code InputBox prompter for JumpServer MFA codes.
 * Queuing prevents overlapping prompts (which cancel each other in VS Code).
 */
export function createMfaCodePrompter(
  name: string
): (challenge: Record<string, unknown>) => Promise<string | undefined> {
  return (challenge) => {
    const run = async (): Promise<string | undefined> => {
      const prompt = challenge?.source === 'web'
        ? t('Enter the MFA verification code for {name} (web terminal session)', { name })
        : t('Enter the MFA verification code for {name}', { name });
      const code = await vscode.window.showInputBox({
        prompt,
        password: true,
        ignoreFocusOut: true
      });
      return code?.trim() || undefined;
    };
    const next = mfaPromptQueue.then(run, run);
    mfaPromptQueue = next.catch(() => undefined);
    return next;
  };
}
