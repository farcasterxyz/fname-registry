// The part of an Alchemy path before the key: /v2/<key>, /nft/v3/<key>/..., /data/v1/<key>/...
const BEFORE_ALCHEMY_KEY = /^((?:\/[a-z]+)?\/v\d+\/)[^/]+/;

/**
 * Alchemy takes its API key as part of the URL path. Returns the URL with the key masked and without its query, or
 * undefined if the URL holds no Alchemy key.
 */
export function maskAlchemyKey(rawUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (!url.hostname.endsWith('.alchemy.com') || !BEFORE_ALCHEMY_KEY.test(url.pathname)) {
    return undefined;
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(BEFORE_ALCHEMY_KEY, '$1redacted')}`;
}
