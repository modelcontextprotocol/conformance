import { describe, expect, it } from 'vitest';
import { validateAuthorizationResponse } from './authorizationRequest';

const OPTIONS = {
  url: 'https://as.example',
  port: 45679,
  clientId: 'test-client-id'
};
const METADATA = { issuer: OPTIONS.url };
const CALLBACK = 'http://127.0.0.1:45679/callback';

describe('validateAuthorizationResponse', () => {
  it.each([
    '?code=abc&state=expected',
    '?error=invalid_request&state=expected',
    '?code=abc&state=expected&iss=https://as.example',
    '?error=invalid_request&state=expected&iss=https://as.example'
  ])('accepts a bound response: %s', (query) => {
    expect(
      validateAuthorizationResponse(
        new URL(CALLBACK + query),
        'expected',
        METADATA,
        OPTIONS
      )
    ).toEqual({
      redirectErrors: [],
      stateError: undefined,
      issuerError: undefined
    });
  });

  it('reports origin and path errors independently of state and issuer', () => {
    expect(
      validateAuthorizationResponse(
        new URL(
          'http://wrong.example/wrong?state=forged&iss=https://wrong.example'
        ),
        'expected',
        METADATA,
        OPTIONS
      )
    ).toEqual({
      redirectErrors: [
        'Invalid origin of redirect URL: http://wrong.example',
        'Invalid path of redirect URL: /wrong'
      ],
      stateError: 'Invalid state parameter: forged',
      issuerError: 'Invalid iss parameter: https://wrong.example'
    });
  });

  it.each([
    ['?code=abc', 'missing'],
    ['?error=invalid_request&state=forged', 'forged'],
    ['?code=abc&state=expected&state=expected', 'expected,expected']
  ])('rejects missing, mismatched or repeated state: %s', (query, value) => {
    expect(
      validateAuthorizationResponse(
        new URL(CALLBACK + query),
        'expected',
        METADATA,
        OPTIONS
      ).stateError
    ).toBe(`Invalid state parameter: ${value}`);
  });

  it.each([
    ['https://wrong.example', 'https://wrong.example'],
    [
      'https://as.example&iss=https://as.example',
      'https://as.example,https://as.example'
    ]
  ])('rejects mismatched or repeated issuer: %s', (issuer, value) => {
    expect(
      validateAuthorizationResponse(
        new URL(`${CALLBACK}?state=expected&iss=${issuer}`),
        'expected',
        METADATA,
        OPTIONS
      ).issuerError
    ).toBe(`Invalid iss parameter: ${value}`);
  });
});
