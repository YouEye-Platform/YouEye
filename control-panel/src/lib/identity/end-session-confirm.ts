import { NextResponse } from 'next/server';
import { settingsService } from '@/lib/settings';
import { identityPageLanguage } from '@/lib/identity/page-language';

/**
 * The page YouEye ID shows for an end-session request without `id_token_hint` while someone is signed in.
 * Signing out on that GET let any page (an app on the box, a site anywhere) end the user's YouEye ID session with
 * one link or image; OpenID RP-Initiated Logout asks the provider to confirm in that case. The form posts back to the
 * same end-session URL (same query), where the POST is accepted only from YouEye ID's own origin. In the signed-in
 * person's language, as the consent page.
 */
function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

async function brandName(): Promise<string> {
  try {
    const raw = await settingsService.getRaw();
    return typeof raw?.site_name === 'string' && raw.site_name.trim() ? raw.site_name.trim() : 'YouEye';
  } catch {
    return 'YouEye';
  }
}

export async function renderEndSessionConfirmation(opts: {
  clientId: string;
  /** The end-session query as the client sent it (post_logout_redirect_uri, state). */
  query: string;
  /** Where "Stay signed in" goes. */
  stayUrl: string;
  appName: string;
  /** The signed-in YouEye ID user (verified): their language. */
  userId: string | null;
}): Promise<NextResponse> {
  const [brand, { locale, direction, t }] = await Promise.all([brandName(), identityPageLanguage(opts.userId)]);
  const action = `/application/o/${encodeURIComponent(opts.clientId)}/end-session${opts.query ? `?${opts.query}` : ''}`;
  const html = `<!doctype html>
<html lang="${escapeHtml(locale)}" dir="${direction}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="referrer" content="same-origin" />
<title>${escapeHtml(t("mdc88bc1ad6f4", { brand }))}</title>
<style>
  :root{ --bg:#fafafa; --surface:#fff; --border:#e4e4e7; --text:#18181b; --muted:#71717a; --accent:#2563eb; --accent-hover:#1d4ed8; }
  @media (prefers-color-scheme: dark){ :root{ --bg:#0a0a0a; --surface:#171717; --border:#27272a; --text:#fafafa; --muted:#a1a1aa; --accent:#3b82f6; --accent-hover:#60a5fa; } }
  *{box-sizing:border-box}
  body{ margin:0; min-height:100vh; display:grid; place-items:center; padding:24px; color:var(--text); background:var(--bg);
    font-family:"Geist Sans",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif; }
  main{display:grid; justify-items:center; gap:22px; width:min(440px,100%)}
  .brand{font-size:24px; font-weight:700; letter-spacing:-.02em}
  .panel{ width:100%; padding:28px; display:grid; gap:16px; text-align:center; background:var(--surface);
    border:1px solid var(--border); border-radius:12px; box-shadow:0 1px 2px rgba(0,0,0,.05); }
  h1{font-size:19px; font-weight:600; margin:0}
  p{color:var(--muted); font-size:13.5px; line-height:1.5; margin:0}
  form{display:flex; gap:10px; justify-content:center; margin:4px 0 0}
  .btn{ font:inherit; font-size:13.5px; font-weight:500; padding:9px 16px; border-radius:8px; border:1px solid transparent;
    cursor:pointer; text-decoration:none; display:inline-block; }
  .btn-primary{background:var(--accent); color:#fff}
  .btn-primary:hover{background:var(--accent-hover)}
  .btn-secondary{background:var(--surface); color:var(--text); border-color:var(--border)}
</style>
</head>
<body>
<main>
  <div class="brand">${escapeHtml(brand)}</div>
  <section class="panel">
    <h1>${escapeHtml(t("m01278b0d9442", { brand }))}</h1>
    <p>${escapeHtml(t("m3bafdbaba8ad", { app: opts.appName, brand }))}</p>
    <form method="post" action="${escapeHtml(action)}">
      <a class="btn btn-secondary" href="${escapeHtml(opts.stayUrl)}">${escapeHtml(t("mb0a1ca803387"))}</a>
      <button class="btn btn-primary" type="submit">${escapeHtml(t("m48f0d3d397d4"))}</button>
    </form>
  </section>
</main>
</body>
</html>`;
  return new NextResponse(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
