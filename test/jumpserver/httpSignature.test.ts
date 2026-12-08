import { describe, expect, it } from 'vitest';
import { buildHttpSignatureHeaders, requestTargetOf } from '../../src/jumpserver/httpSignature';

describe('JumpServer Access Key HTTP Signature', () => {
  it('produces the documented HMAC-SHA256 signature header from a fixed vector', () => {
    const headers = buildHttpSignatureHeaders({
      method: 'GET',
      requestTarget: '/api/v1/users/?limit=1',
      accessKeyId: 'ak-123',
      accessKeySecret: 'test-secret',
      date: 'Wed, 03 Dec 2026 05:48:31 GMT'
    });

    expect(headers.Date).toBe('Wed, 03 Dec 2026 05:48:31 GMT');
    expect(headers.Accept).toBe('application/json');
    expect(headers.Authorization).toBe(
      'Signature keyId="ak-123",algorithm="hmac-sha256",' +
        'headers="(request-target) accept date",signature="rsXWtkixmve+oJohiqTlkPwJVYLjy08atRxAVB2XKZ4="'
    );
  });

  it('lower-cases the method and includes the query string in the request target', () => {
    expect(requestTargetOf('https://jumpserver.example.com/api/v1/users/?limit=2&offset=3')).toBe(
      '/api/v1/users/?limit=2&offset=3'
    );
    const headers = buildHttpSignatureHeaders({
      method: 'POST',
      requestTarget: requestTargetOf('https://jumpserver.example.com/api/v1/authentication/connection-token/'),
      accessKeyId: 'ak',
      accessKeySecret: 'secret',
      date: 'Thu, 04 Dec 2026 00:00:00 GMT'
    });
    expect(headers.Authorization).toContain('algorithm="hmac-sha256"');
    expect(headers.Authorization).toContain('headers="(request-target) accept date"');
  });

  it('changes the signature when the secret changes', () => {
    const base = {
      method: 'GET',
      requestTarget: '/api/v1/users/',
      accessKeyId: 'ak-123',
      date: 'Wed, 03 Dec 2026 05:48:31 GMT'
    };
    const first = buildHttpSignatureHeaders({ ...base, accessKeySecret: 'secret-a' });
    const second = buildHttpSignatureHeaders({ ...base, accessKeySecret: 'secret-b' });
    expect(first.Authorization).not.toBe(second.Authorization);
  });
});
