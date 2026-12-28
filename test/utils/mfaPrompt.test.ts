import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { createMfaCodePrompter } from '../../src/utils/mfaPrompt';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('createMfaCodePrompter', () => {
  it('uses distinct prompts for REST vs web terminal MFA challenges and trims input', async () => {
    const showInputBox = vi.mocked(vscode.window.showInputBox)
      .mockResolvedValueOnce(' 123456 ')
      .mockResolvedValueOnce('654321');
    const prompt = createMfaCodePrompter('prod');

    await expect(prompt({ source: 'rest' })).resolves.toBe('123456');
    await expect(prompt({ source: 'web' })).resolves.toBe('654321');

    expect(showInputBox).toHaveBeenNthCalledWith(1, expect.objectContaining({
      prompt: expect.stringContaining('prod'),
      password: true,
      ignoreFocusOut: true
    }));
    expect(showInputBox).toHaveBeenNthCalledWith(2, expect.objectContaining({
      prompt: expect.stringContaining('web terminal session'),
      password: true,
      ignoreFocusOut: true
    }));
  });

  it('serializes concurrent MFA prompts so VS Code never cancels one with another', async () => {
    let resolveFirst: ((value: string | undefined) => void) | undefined;
    const order: string[] = [];
    vi.mocked(vscode.window.showInputBox).mockImplementation((options) => {
      order.push(`open:${options?.prompt}`);
      if (!resolveFirst) {
        return new Promise((resolve) => {
          resolveFirst = (value) => {
            order.push(`close:${options?.prompt}`);
            resolve(value);
          };
        });
      }
      order.push(`close:${options?.prompt}`);
      return Promise.resolve('222222');
    });

    const promptA = createMfaCodePrompter('bastion-a');
    const promptB = createMfaCodePrompter('bastion-b');

    const p1 = promptA({ source: 'rest' });
    const p2 = promptB({ source: 'web' });
    await Promise.resolve();
    await Promise.resolve();

    expect(order).toEqual(['open:Enter the MFA verification code for bastion-a']);
    resolveFirst?.('111111');

    await expect(Promise.all([p1, p2])).resolves.toEqual(['111111', '222222']);
    expect(order).toEqual([
      'open:Enter the MFA verification code for bastion-a',
      'close:Enter the MFA verification code for bastion-a',
      'open:Enter the MFA verification code for bastion-b (web terminal session)',
      'close:Enter the MFA verification code for bastion-b (web terminal session)'
    ]);
  });

  it('returns undefined when the user cancels or enters only whitespace', async () => {
    vi.mocked(vscode.window.showInputBox)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce('   ');
    const prompt = createMfaCodePrompter('prod');

    await expect(prompt({})).resolves.toBeUndefined();
    await expect(prompt({})).resolves.toBeUndefined();
  });
});
