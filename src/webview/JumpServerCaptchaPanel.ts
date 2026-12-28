import * as vscode from 'vscode';
import { t } from '../i18n/t';
import type {
  JumpServerCaptchaAnswer,
  JumpServerCaptchaChallenge
} from '../jumpserver/JumpServerClient';
import { createNonce } from '../utils/nonce';

let captchaPromptQueue: Promise<unknown> = Promise.resolve();

interface CaptchaMessage {
  type?: string;
  code?: unknown;
}

/**
 * Builds a serialized Webview captcha prompter for JumpServer web login.
 * Images are passed as `data:` URIs fetched through the extension host so the
 * Webview never makes direct network requests and stays behind a strict CSP.
 */
export function createCaptchaPrompter(
  name: string
): (challenge: JumpServerCaptchaChallenge) => Promise<JumpServerCaptchaAnswer | undefined> {
  return (challenge) => {
    const run = () => openCaptchaPanel(name, challenge);
    const next = captchaPromptQueue.then(run, run);
    captchaPromptQueue = next.catch(() => undefined);
    return next;
  };
}

function openCaptchaPanel(
  name: string,
  challenge: JumpServerCaptchaChallenge
): Promise<JumpServerCaptchaAnswer | undefined> {
  return new Promise((resolve) => {
    const panel = vscode.window.createWebviewPanel(
      'jumpserverCaptcha',
      t('JumpServer Captcha - {name}', { name }),
      vscode.ViewColumn.Active,
      { enableScripts: true }
    );
    let currentKey = challenge.key;
    let settled = false;
    const settle = (value: JumpServerCaptchaAnswer | undefined, closePanel: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
      if (closePanel) {
        panel.dispose();
      }
    };

    panel.webview.html = renderJumpServerCaptchaHtml({
      name,
      imageDataUrl: challenge.imageDataUrl,
      canRefresh: Boolean(challenge.refresh)
    });

    panel.onDidDispose(() => settle(undefined, false));

    panel.webview.onDidReceiveMessage(async (message: CaptchaMessage) => {
      if (message?.type === 'cancel') {
        settle(undefined, true);
        return;
      }
      if (message?.type === 'submit') {
        const code = typeof message.code === 'string' ? message.code.trim() : '';
        if (!code) {
          return;
        }
        settle({ key: currentKey, code }, true);
        return;
      }
      if (message?.type === 'refresh' && challenge.refresh) {
        try {
          const refreshed = await challenge.refresh();
          if (settled) {
            return;
          }
          currentKey = refreshed.key;
          await panel.webview.postMessage({ type: 'image', imageDataUrl: refreshed.imageDataUrl });
        } catch (error) {
          if (settled) {
            return;
          }
          const messageText = error instanceof Error ? error.message : String(error);
          await panel.webview.postMessage({ type: 'error', message: messageText });
        }
      }
    });
  });
}

export function renderJumpServerCaptchaHtml(input: {
  name: string;
  imageDataUrl: string;
  canRefresh: boolean;
}): string {
  const nonce = createNonce();
  const title = t('Enter the verification code shown in the image for {name}', { name: input.name });
  const refreshHint = t('Click the image to refresh');
  const submitLabel = t('Submit');
  const refreshLabel = t('Refresh');
  const cancelLabel = t('Cancel');
  const refreshButton = input.canRefresh
    ? `<button type="button" id="refreshBtn" class="secondary">${escapeHtml(refreshLabel)}</button>`
    : '';
  const imgClass = input.canRefresh ? 'captcha-img clickable' : 'captcha-img';
  const imgTitle = input.canRefresh ? ` title="${escapeAttr(refreshHint)}"` : '';
  const hintHtml = input.canRefresh ? `<p class="hint">${escapeHtml(refreshHint)}</p>` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style nonce="${nonce}">
    body {
      font-family: var(--vscode-font-family, sans-serif);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      display: flex;
      justify-content: center;
      padding: 40px 20px;
    }
    .card {
      width: 100%;
      max-width: 380px;
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3));
      border-radius: 6px;
      padding: 24px;
      box-sizing: border-box;
    }
    h2 {
      font-size: 14px;
      font-weight: 600;
      margin: 0 0 16px 0;
    }
    .captcha-box {
      display: flex;
      flex-direction: column;
      align-items: center;
      margin-bottom: 12px;
    }
    .captcha-img {
      max-width: 100%;
      min-height: 44px;
      background: #fff;
      border-radius: 4px;
      padding: 4px;
      border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.4));
    }
    .captcha-img.clickable {
      cursor: pointer;
    }
    .hint {
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
      margin: 6px 0 0 0;
    }
    input[type="text"] {
      width: 100%;
      box-sizing: border-box;
      padding: 6px 8px;
      font-size: 14px;
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.4));
      border-radius: 3px;
      margin-bottom: 14px;
    }
    .actions {
      display: flex;
      gap: 8px;
    }
    button {
      padding: 6px 14px;
      font-size: 13px;
      border: none;
      border-radius: 3px;
      cursor: pointer;
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
    }
    button.secondary {
      color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
      background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.2));
    }
    button:disabled {
      opacity: 0.6;
      cursor: default;
    }
    .error {
      color: var(--vscode-errorForeground, #f48771);
      font-size: 12px;
      margin: 10px 0 0 0;
    }
  </style>
</head>
<body>
  <main class="card">
    <h2>${escapeHtml(title)}</h2>
    <div class="captcha-box">
      <img id="captchaImg" class="${imgClass}" src="${escapeAttr(input.imageDataUrl)}" alt="captcha"${imgTitle} />
      ${hintHtml}
    </div>
    <form id="captchaForm">
      <input id="captchaCode" type="text" autocomplete="off" spellcheck="false" required autofocus />
      <div class="actions">
        <button type="submit" id="submitBtn">${escapeHtml(submitLabel)}</button>
        ${refreshButton}
        <button type="button" id="cancelBtn" class="secondary">${escapeHtml(cancelLabel)}</button>
      </div>
      <p id="errorBanner" class="error" hidden></p>
    </form>
  </main>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const canRefresh = ${input.canRefresh ? 'true' : 'false'};
    const img = document.getElementById('captchaImg');
    const form = document.getElementById('captchaForm');
    const input = document.getElementById('captchaCode');
    const refreshBtn = document.getElementById('refreshBtn');
    const cancelBtn = document.getElementById('cancelBtn');
    const errorBanner = document.getElementById('errorBanner');

    function setError(msg) {
      if (!msg) {
        errorBanner.hidden = true;
        errorBanner.textContent = '';
        return;
      }
      errorBanner.hidden = false;
      errorBanner.textContent = msg;
    }

    function requestRefresh() {
      if (!canRefresh) return;
      setError('');
      if (refreshBtn) refreshBtn.disabled = true;
      vscode.postMessage({ type: 'refresh' });
    }

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const code = input.value.trim();
      if (!code) return;
      vscode.postMessage({ type: 'submit', code });
    });

    if (canRefresh) {
      img.addEventListener('click', requestRefresh);
      if (refreshBtn) refreshBtn.addEventListener('click', requestRefresh);
    }
    cancelBtn.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg && msg.type === 'image' && typeof msg.imageDataUrl === 'string') {
        img.src = msg.imageDataUrl;
        if (refreshBtn) refreshBtn.disabled = false;
        input.value = '';
        input.focus();
      } else if (msg && msg.type === 'error' && typeof msg.message === 'string') {
        setError(msg.message);
        if (refreshBtn) refreshBtn.disabled = false;
      }
    });

    setTimeout(() => input.focus(), 0);
  </script>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replaceAll('"', '&quot;');
}
