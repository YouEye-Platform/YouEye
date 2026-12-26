/** Text of others (an error, an app's own words) made fit for the saved operation and the screens. */
export function sanitiseText(value: string | undefined, maxLength = 4_096): string | undefined {
  if (!value) return value;
  return value
    // Signed CDN/registry URLs carry credentials in their query (?Expires=…&Signature=…).
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'<>]+@/gi, '$1')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#"'<>]*)[?#][^\s"'<>]*/gi, '$1')
    .replace(/ye_app_v1_[A-Za-z0-9_-]{43}/g, '[REDACTED]')
    .replace(/\b(Bearer)\s+[^\s"']+/gi, '$1 [REDACTED]')
    .replace(/\b(password|token|secret|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .slice(0, maxLength);
}
