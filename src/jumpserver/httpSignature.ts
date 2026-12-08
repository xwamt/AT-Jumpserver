import { createHmac } from 'node:crypto';

/**
 * JumpServer Access Key authentication uses an HMAC-SHA256 HTTP Signature
 * instead of a Bearer token. The signed string covers the request target,
 * `accept`, and `date`; the server reconstructs it from the same headers and
 * verifies the base64 digest with the Access Key Secret.
 *
 * Kept free of `vscode` and of `JumpServerClient` so the signature can be
 * verified against published vectors and reused by any transport.
 */
export interface HttpSignatureHeaders {
  Accept: string;
  Date: string;
  /**
   * `drf-httpsig` reads the signature from the `Authorization` header, not a
   * `Signature` header: `Authorization: Signature keyId="...",...`.
   */
  Authorization: string;
}

export interface BuildHttpSignatureInput {
  method: string;
  /** Path plus query string exactly as sent, e.g. `/api/v1/users/?limit=10`. */
  requestTarget: string;
  accessKeyId: string;
  accessKeySecret: string;
  /** RFC 1123 date; defaults to the current clock. */
  date?: string;
  accept?: string;
}

export function buildHttpSignatureHeaders(input: BuildHttpSignatureInput): HttpSignatureHeaders {
  const accept = input.accept ?? 'application/json';
  const date = input.date ?? new Date().toUTCString().replace(/UTC$/, 'GMT');
  const signingString =
    `(request-target): ${input.method.toLowerCase()} ${input.requestTarget}\n` +
    `accept: ${accept}\n` +
    `date: ${date}`;
  const signature = createHmac('sha256', input.accessKeySecret).update(signingString, 'utf8').digest('base64');
  return {
    Accept: accept,
    Date: date,
    Authorization:
      `Signature keyId="${input.accessKeyId}",algorithm="hmac-sha256",` +
      `headers="(request-target) accept date",signature="${signature}"`
  };
}

/** Absolute URL to the `(request-target)` form the signature covers. */
export function requestTargetOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}
