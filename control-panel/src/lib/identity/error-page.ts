import { NextResponse } from 'next/server';
import { settingsService } from '@/lib/settings';
import { identityPageLanguage } from '@/lib/identity/page-language';

// Friendly identity error page, in the person's language. Replaces raw JSON
// (`{"error":"invalid_redirect_uri"}`) on USER-FACING identity routes with the
// error.html mockup: warn glyph, human title, explanation, Go home / Try again,
// collapsed technical details. Built on the shared token values (light + dark via
// prefers-color-scheme), no hand-rolled hex outside this one renderer.
//
// NOTE: the OAuth `token` and `userinfo` endpoints are machine-to-machine and
// MUST keep returning JSON per the OAuth2 spec — they are intentionally NOT routed
// through this renderer.

/** Message keys (the English text is in `messages/en.json`; every language has them). */
type ErrorCopy = { title: string; message: string };

const ERROR_COPY: Record<string, ErrorCopy> = {
  // That sign-in link didn’t work / The app sent a sign-in address this server doesn’t recognize…
  invalid_redirect_uri: { title: 'm22fb776de749', message: 'm5330c5b8579f' },
  // We don’t recognize this app / The app that sent you here isn’t registered with this server…
  invalid_client: { title: 'm0c7646075fd1', message: 'm29a58aa5e608' },
  // This sign-in request isn’t supported / The app asked to sign you in a way this server doesn’t support…
  unsupported_response_type: { title: 'm29a54ec72fa0', message: 'mfe74d1c7ed3d' },
  // Something was missing from that request / Part of the sign-in request was incomplete…
  invalid_request: { title: 'm6e3f811c2d28', message: 'm5e1275548954' },
  // You don’t have access to this app / This app isn’t shared with you, or your access to it was taken away…
  app_access_denied: { title: 'm94ef44dffb13', message: 'm654d7d9ab20c' },
  // This link is too long / This link is too long to keep through sign-in. Sign in, then open the link again.
  link_too_long: { title: 'm7d93cc69dab1', message: 'm7490390f4fd3' },
  // YouEye is starting / This app isn’t ready yet. The page opens it by itself as soon as it is.
  app_starting: { title: 'mb066c1977aad', message: 'm42fefe805d95' },
  // This app isn’t running / It is turned off, or being updated. The page opens it by itself as soon as it is back…
  app_off: { title: 'm3c1f0a9be742', message: 'm8d52e7c4f016' },
  // Something needs attention / Something went wrong completing this request…
  default: { title: 'm709b8bec79cb', message: 'm32b7d7959cc2' },
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function brandName(): Promise<string> {
  try {
    const raw = await settingsService.getRaw();
    const name = typeof raw?.site_name === 'string' && raw.site_name.trim() ? raw.site_name.trim() : 'YouEye';
    return name;
  } catch {
    return 'YouEye';
  }
}

const FONT_FACES = `@font-face{font-family:"YouEye Plex Sans";src:url("/onboarding-fonts/IBMPlexSans-Regular.woff2") format("woff2");font-weight:400 500;font-display:swap}@font-face{font-family:"YouEye Plex Sans";src:url("/onboarding-fonts/IBMPlexSans-SemiBold.woff2") format("woff2");font-weight:600 900;font-display:swap}@font-face{font-family:"YouEye Plex Mono";src:url("/onboarding-fonts/IBMPlexMono-Regular.woff2") format("woff2");font-weight:400;font-display:swap}`;

/**
 * Render the friendly identity error page as an HTML NextResponse.
 * `code` selects human copy; `technical` is shown only inside <details>.
 */
export async function renderIdentityErrorPage(opts: {
  code: string;
  status?: number;
  technical?: string;
  homeUrl?: string;
  retryUrl?: string;
  /** The signed-in YouEye ID user (verified), if any: their language; else the box's. */
  userId?: string | null;
  /**
   * false: the page is answered at another app's address (the gate), where the box's fonts can't be loaded (the gate
   * refuses them too): the system fonts are used.
   */
  ownFonts?: boolean;
  /** The page opens its address again by itself after this many seconds. */
  reloadSeconds?: number;
}): Promise<NextResponse> {
  const copy = ERROR_COPY[opts.code] || ERROR_COPY.default;
  const [brand, { locale, direction, t }] = await Promise.all([brandName(), identityPageLanguage(opts.userId ?? null)]);
  const home = opts.homeUrl || '/';
  const retryHref = opts.retryUrl || 'javascript:history.back()';
  const technical = opts.technical
    ? `<details><summary>${escapeHtml(t('m890ab358a55d'))}</summary><code>${escapeHtml(`${opts.code} — ${opts.technical}`)}</code></details>`
    : `<details><summary>${escapeHtml(t('m890ab358a55d'))}</summary><code>${escapeHtml(opts.code)}</code></details>`;

  const html = `<!doctype html>
<html lang="${escapeHtml(locale)}" dir="${direction}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
${opts.reloadSeconds ? `<meta http-equiv="refresh" content="${opts.reloadSeconds}" />\n` : ''}<title>${escapeHtml(t("m9f5c0c20c831", { brand }))}</title>
<style>
${opts.ownFonts === false ? '' : FONT_FACES}
  :root{
    --bg:#f1f4f5; --surface:#ffffff; --border:#dce2e6; --text:#242a30; --muted:#5e6b75;
    --faint:#7a8792; --accent:#2c617f; --accent-hover:#234f68; --on-accent:#ffffff; --warn:#d97706; --warn-soft:#fef3c7;
  }
  @media (prefers-color-scheme: dark){
    :root{
      --bg:#11171b; --surface:#191f24; --border:#3a454e; --text:#e9eff2; --muted:#afbbc4;
      --faint:#83919b; --accent:#a8d3eb; --accent-hover:#c2e1f2; --on-accent:#163043; --warn:#eab308; --warn-soft:rgba(234,179,8,.15);
    }
  }
  *{box-sizing:border-box}
  body{
    margin:0; min-height:100vh; display:grid; place-items:center; padding:24px;
    font-family:"YouEye Plex Sans", ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
    color:var(--text);
    background:var(--bg);
  }
  main{display:grid; justify-items:center; gap:22px; width:min(440px,100%)}
  .brand{font-size:24px; font-weight:700; letter-spacing:-.02em}
  .panel{
    width:100%; padding:28px; display:grid; gap:16px; text-align:center;
    background:var(--surface); border:1px solid var(--border); border-radius:8px;
    box-shadow:none;
  }
  .glyph{
    width:52px;height:52px;border-radius:50%;margin:0 auto;
    background:var(--warn-soft); color:var(--warn);
    display:grid; place-items:center; font-size:24px; font-weight:700;
  }
  h1{font-size:19px; font-weight:600; margin:0}
  p{color:var(--muted); font-size:13.5px; line-height:1.5; margin:0}
  .actions{display:flex; gap:10px; justify-content:center; margin-top:4px}
  .btn{
    font:inherit; font-size:13.5px; font-weight:500; padding:9px 16px; border-radius:8px;
    border:1px solid transparent; cursor:pointer; text-decoration:none; display:inline-flex; align-items:center; justify-content:center; min-height:44px;
  }
  .btn-primary{background:var(--accent); color:var(--on-accent, #fff)}
  .btn-primary:hover{background:var(--accent-hover)}
  .btn-secondary{background:var(--surface); color:var(--text); border-color:var(--border)}
  details{text-align:left; border-top:1px solid var(--border); padding-top:12px; margin-top:4px}
  summary{font-size:13px; color:var(--muted); cursor:pointer}
  details code{font-size:12px; color:var(--faint); display:block; margin-top:6px; word-break:break-all; font-family:"YouEye Plex Mono",ui-monospace,monospace}
  a:focus-visible,button:focus-visible,summary:focus-visible{outline:2px solid var(--accent); outline-offset:2px}
</style>
</head>
<body>
<main>
  <div class="brand">${escapeHtml(brand)}</div>
  <section class="panel">
    <div class="glyph">!</div>
    <h1>${escapeHtml(t(copy.title))}</h1>
    <p>${escapeHtml(t(copy.message))}</p>
    <div class="actions">
      <a class="btn btn-secondary" href="${escapeHtml(home)}">${escapeHtml(t("ma0aac9145249"))}</a>
      <a class="btn btn-primary" href="${escapeHtml(retryHref)}">${escapeHtml(t("md8b8392e2c54"))}</a>
    </div>
    ${technical}
  </section>
</main>
</body>
</html>`;

  return new NextResponse(html, {
    status: opts.status ?? 400,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}
