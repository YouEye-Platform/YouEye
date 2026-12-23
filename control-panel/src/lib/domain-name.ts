/**
 * One check for the box's domain (its address: Settings, `youeye domain set`, first setup, a certificate order) and
 * for the names of local DNS records. Dependency-free, so routes and their tests share it.
 *
 * A name is labels joined by dots: each label 1 to 63 letters, digits and hyphens, never a hyphen at either end
 * (`my-site`, `a1`, `xn--bcher-kva` are labels); 253 characters at most; a top label that is not all digits, so an
 * IPv4 address is never a name. The box's domain has at least two labels and 189 characters at most, so every name
 * the box serves under it (`id.`, `control.`, an app's own label of up to 63 characters) stays within 253; a record
 * name may be one label (a LAN host such as `nas`).
 */

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_NAME = 253;
const MAX_BOX_DOMAIN = MAX_NAME - 64;

/** The domain as it is stored: trimmed, lower-cased, without trailing dots. */
export function normalizeDomainName(name: string): string {
  return name.trim().toLowerCase().replace(/\.+$/, '');
}

function nameProblem(name: string, minLabels: number, maxLength: number): string | null {
  if (!name) return 'Enter a domain name.';
  if (name.length > maxLength) return `A domain name has ${maxLength} characters at most.`;
  const labels = name.toLowerCase().split('.');
  if (labels.length < minLabels) return 'Enter a name with at least two parts, such as home.example.com.';
  for (const label of labels) {
    if (!label) return 'A domain name has no empty parts (two dots in a row, or a dot at the start).';
    if (label.length > 63) return 'Each part of a domain name has 63 characters at most.';
    if (!LABEL.test(label)) {
      return 'Each part of a domain name holds only letters, digits and hyphens, and does not start or end with a hyphen.';
    }
  }
  if (/^[0-9]+$/.test(labels[labels.length - 1])) return 'Enter a name, not an IP address.';
  return null;
}

/** Why `name` (already normalized) cannot be the box's domain, or null when it can. */
export function domainNameProblem(name: string): string | null {
  return nameProblem(name, 2, MAX_BOX_DOMAIN);
}

/** Why `name` (already normalized) is not a name for a local DNS record (one label allowed), or null when it is one. */
export function recordNameProblem(name: string): string | null {
  return nameProblem(name, 1, MAX_NAME);
}
