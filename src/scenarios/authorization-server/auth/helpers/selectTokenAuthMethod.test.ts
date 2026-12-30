import { describe, it, expect, vi, afterEach } from 'vitest';
import { selectTokenAuthMethod } from './selectTokenAuthMethod';

const SECRET = 'secret';

describe('selectTokenAuthMethod', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    // [clientSecret, token_endpoint_auth_methods_supported, expected]
    [undefined, ['client_secret_post', 'client_secret_basic'], 'none'],
    [undefined, ['none'], 'none'],
    [undefined, undefined, 'none'],
    [SECRET, ['none', 'client_secret_basic'], 'client_secret_basic'],
    [SECRET, ['none', 'client_secret_post'], 'client_secret_post'],
    [
      SECRET,
      ['client_secret_post', 'client_secret_basic'],
      'client_secret_basic'
    ],
    [SECRET, ['client_secret_post'], 'client_secret_post'],
    [SECRET, undefined, 'client_secret_basic'],
    [SECRET, ['none'], 'client_secret_basic'],
    [SECRET, ['private_key_jwt'], null],
    [SECRET, ['none', 'private_key_jwt'], null]
  ] as const)(
    'clientSecret=%s, supported=%j → %s',
    (clientSecret, supported, expected) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const metadata =
        supported === undefined
          ? {}
          : { token_endpoint_auth_methods_supported: [...supported] };

      expect(selectTokenAuthMethod(metadata, clientSecret)).toBe(expected);
    }
  );

  it('warns only when falling back from a none-only AS', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    selectTokenAuthMethod(
      {
        token_endpoint_auth_methods_supported: ['none', 'client_secret_basic']
      },
      SECRET
    );
    expect(warn).not.toHaveBeenCalled();

    selectTokenAuthMethod(
      { token_endpoint_auth_methods_supported: ['none'] },
      SECRET
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(
      "Falling back to 'client_secret_basic'"
    );
  });
});
