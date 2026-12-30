import { jest } from '@jest/globals';
import { maskAlchemyKey } from '../src/redactUrl.js';

const KEY = 'fakeAlchemyKey1234567';

describe('maskAlchemyKey', () => {
  test.each([
    [`https://opt-mainnet.g.alchemy.com/v2/${KEY}`, 'https://opt-mainnet.g.alchemy.com/v2/redacted'],
    [`https://opt-mainnet.g.alchemy.com/v2/${KEY}?a=1`, 'https://opt-mainnet.g.alchemy.com/v2/redacted'],
    [
      `https://opt-mainnet.g.alchemy.com/nft/v3/${KEY}/getNFTsForOwner`,
      'https://opt-mainnet.g.alchemy.com/nft/v3/redacted/getNFTsForOwner',
    ],
  ])('masks the key in %s', (url, expected) => {
    expect(maskAlchemyKey(url)).toBe(expected);
  });

  test.each([
    'https://opt-mainnet.g.alchemy.com/v2',
    'https://mainnet.optimism.io/v2/something',
    'https://notalchemy.com/v2/something',
    'not a url',
  ])('has nothing to mask in %s', (url) => {
    expect(maskAlchemyKey(url)).toBeUndefined();
  });
});

describe('tracing', () => {
  const use = jest.fn<(name: string, config: any) => void>();

  beforeAll(async () => {
    jest.unstable_mockModule('dd-trace', () => ({ default: { tracer: { init: jest.fn(), use } } }));
    await import('../src/tracing.js');
  });

  const hookOf = (name: string) => {
    const config = use.mock.calls.find((call) => call[0] === name)?.[1];
    return (config?.client ?? config)?.hooks.request;
  };

  // The shapes that dd-trace passes: a ClientRequest from http and a Request from fetch.
  const requestTo = {
    http: (host: string, path: string) => ({ protocol: 'https:', host, path }),
    fetch: (host: string, path: string) => new Request(`https://${host}${path}`),
  };

  test.each(['http', 'fetch'] as const)('masks the Alchemy key on %s spans', (name) => {
    const span = { setTag: jest.fn() };
    hookOf(name)(span, requestTo[name]('opt-mainnet.g.alchemy.com', `/v2/${KEY}`));
    expect(span.setTag.mock.calls).toEqual([['http.url', 'https://opt-mainnet.g.alchemy.com/v2/redacted']]);
  });

  test.each(['http', 'fetch'] as const)('leaves other %s spans alone', (name) => {
    const span = { setTag: jest.fn() };
    hookOf(name)(span, requestTo[name]('mainnet.optimism.io', '/'));
    hookOf(name)(span, undefined);
    expect(span.setTag).not.toHaveBeenCalled();
  });
});
