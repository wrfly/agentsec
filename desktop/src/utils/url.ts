/**
 * Strictly validates that a URL uses an external http: or https: protocol.
 * Rejects javascript:, file:, data:, relative paths, empty strings, and malformed URLs.
 */
export function isSafeExternalHttpUrl(urlString?: string | null): boolean {
  if (typeof urlString !== 'string') {
    return false;
  }
  const trimmed = urlString.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
