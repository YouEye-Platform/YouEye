'use client';

/**
 * What the box found when it asked the home network's DNS for its own name (Spine's DNS check), and what the owner
 * does about it: the setup pages' "open your server" step and Settings → Network (YouEye Names) show it.
 */
import { useLocale, useTranslations } from 'next-intl';
import { AlertTriangle, CheckCircle2, Info, Loader2, RefreshCw } from 'lucide-react';
import { dnsCheckNoticeKind, wrongAddresses, type DnsCheckSummary } from '@/lib/setup/dns-check';

interface Props {
  summary: DnsCheckSummary | null;
  /** The box's LAN address for "use this server as DNS" when the check does not name one. */
  serverIp?: string;
  /** Show every result (YouEye Names, Settings); else only a router dropping the answer and a wrong address. */
  allResults: boolean;
  /** The browser's own probe failed: an `ok` from the network then points at this device's DNS. */
  browserUnreachable?: boolean;
  checking?: boolean;
  /** Say so, with "check again", when there is no result to show (Spine did not answer, or could not check). */
  showUnavailable?: boolean;
  onCheckAgain?: () => void;
}

// Router commands stay as they are in every language.
const openWrtCommand = (domain: string) =>
  `uci add_list dhcp.@dnsmasq[0].rebind_domain='${domain}'\nuci commit dhcp && /etc/init.d/dnsmasq restart`;
const pfSenseOptions = (domain: string) => `server:\n  private-domain: "${domain}"`;

function Code({ children }: { children: string }) {
  return (
    <pre className="mt-1 overflow-x-auto rounded-md bg-gray-950 p-2.5 text-[11px] leading-relaxed text-gray-200">{children}</pre>
  );
}

export default function DnsCheckNotice({ summary, serverIp, allResults, browserUnreachable = false, checking = false, showUnavailable = false, onCheckAgain }: Props) {
  const t = useTranslations('dnsCheck');
  const locale = useLocale();
  const kind = dnsCheckNoticeKind(summary, { allResults });
  if (!summary || !kind) {
    if (checking) {
      return <p className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t('checking')}</p>;
    }
    if (!showUnavailable) return null;
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground" data-dns-check="unavailable">
        <span className="flex items-center gap-2"><Info className="h-3.5 w-3.5 shrink-0" />{t('unavailable')}</span>
        {onCheckAgain && (
          <button type="button" onClick={onCheckAgain} className="inline-flex items-center gap-1 text-[11px] font-medium text-foreground hover:underline">
            <RefreshCw className="h-3 w-3" />{t('checkAgain')}
          </button>
        )}
      </div>
    );
  }
  const domain = summary.domain ?? '';
  const ip = summary.expectedAddress ?? serverIp ?? '';
  let time = summary.checkedAt;
  try {
    time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(new Date(summary.checkedAt));
  } catch { /* the raw timestamp */ }

  const footer = (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
      {summary.resolvers.length > 0 && <span>{t('checkedWith', { time, resolvers: summary.resolvers.join(', ') })}</span>}
      {onCheckAgain && (
        <button type="button" onClick={onCheckAgain} disabled={checking} className="inline-flex items-center gap-1 font-medium text-foreground hover:underline disabled:opacity-60">
          {checking ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}{t('checkAgain')}
        </button>
      )}
    </div>
  );

  if (kind === 'dropped') {
    return (
      <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100" data-dns-check="private-answer-dropped">
        <p className="flex items-center gap-2 text-sm font-medium"><AlertTriangle className="h-4 w-4 shrink-0" />{t('droppedTitle')}</p>
        <p className="mt-1 text-xs leading-relaxed">{t('droppedBody', { domain })}</p>
        <ul className="mt-3 space-y-2 text-xs leading-relaxed">
          <li>{t('recipeFritz', { domain })}</li>
          <li>{t('recipeOpenwrt')}<Code>{openWrtCommand(domain)}</Code></li>
          <li>{t('recipePfsense')}<Code>{pfSenseOptions(domain)}</Code></li>
          <li>{t('recipeOpnsense', { domain })}</li>
          <li className="font-medium">{t('recipeBoxDns', { ip })}</li>
        </ul>
        {footer}
      </div>
    );
  }
  if (kind === 'wrong-address' || kind === 'no-answer') {
    return (
      <div className="rounded-lg border bg-muted/40 p-4" data-dns-check={summary.result}>
        <p className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {kind === 'wrong-address'
            ? t('wrongAddress', { domain, addresses: wrongAddresses(summary).join(', '), ip })
            : t('noAnswer', { domain })}
        </p>
        {footer}
      </div>
    );
  }
  return (
    <div className="rounded-lg border bg-muted/40 p-4" data-dns-check="ok">
      <p className="flex items-center gap-2 text-xs text-muted-foreground"><CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-green-600 dark:text-green-400" />{t('ok', { domain })}</p>
      {browserUnreachable && <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{t('okButUnreachable', { ip })}</p>}
      {footer}
    </div>
  );
}
