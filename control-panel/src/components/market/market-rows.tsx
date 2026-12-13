'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FocusEvent, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useLocale, useTranslations as useInterfaceTranslations } from 'next-intl';
import type { AppStatusInfo, MarketApp } from '@/lib/market/types';
import { trendFact } from '@/lib/market/home-order';
import { pluralNumber } from '@/lib/market/popularity-view';
import { installBlockedLabel } from '@/components/market/update-blocked';
import { useAppJob, useCancelAppJob, useWaitingText } from '@/components/market/app-queue-status';
import { DEFAULT_TILE, MarketIcon, MarketPicture, SourceTag, appHref } from '@/components/market/market-parts';

type Tile = { bg: string; fg: string };

/** The app's page with its install dialog open (`?install=1`): where Get leads. */
export function getHref(app: Pick<MarketApp, 'id' | 'sourceId'>): string {
  const href = appHref(app);
  return `${href}${href.includes('?') ? '&' : '?'}install=1`;
}

/**
 * The one action of an app on the home: Get (its page with the install dialog open), Open (the installed app, in a
 * new tab), or the word Installed when it has no address to open. An app that cannot be installed here has none; its
 * line says why.
 */
export function AppAction({ app, status }: { app: MarketApp; status?: AppStatusInfo }) {
  const translateInterface = useInterfaceTranslations('interface');
  const market = useInterfaceTranslations('marketStore');
  const queueText = useInterfaceTranslations('appQueue');
  const waitingText = useWaitingText();
  const cancel = useCancelAppJob();
  const [cancelling, setCancelling] = useState(false);
  // A Cancel that did not go ("It has already started…"), for the job it was pressed for.
  const [cancelProblem, setCancelProblem] = useState<{ jobId: string; text: string } | null>(null);
  const job = useAppJob(app.id);
  const problem = job && cancelProblem?.jobId === job.id ? cancelProblem.text : null;
  const problemLine = problem ? <span className="market-action-problem" role="status">{problem}</span> : null;
  const installed = (status?.status ?? 'not-installed') !== 'not-installed';
  // Its install or update waits its turn: say so (the place in full for a pointer and a screen reader), with Cancel.
  if (job?.state === 'waiting') {
    const place = waitingText(job);
    return (
      <span className="market-action-queued">
        <span className="market-action-queued-row">
          <span className="market-action-state" title={place}>{queueText('waiting')}<span className="sr-only">: {place}</span></span>
          {job.cancellable && (
            <button type="button" className="market-action" disabled={cancelling}
              aria-label={queueText(job.kind === 'update' ? 'cancelUpdate' : job.kind === 'bundle' ? 'cancelBundle' : 'cancelInstall', { app: job.name })}
              onClick={async () => {
                setCancelling(true);
                setCancelProblem(null);
                const text = await cancel(job);
                setCancelling(false);
                if (text) setCancelProblem({ jobId: job.id, text });
              }}>
              {cancelling ? queueText('cancelling') : queueText('cancel')}
            </button>
          )}
        </span>
        {problemLine}
      </span>
    );
  }
  if (job?.state === 'running') {
    const percent = job.progress?.progress;
    const running = <span className="market-action-state">{queueText(job.kind === 'update' ? 'runningShortUpdate' : 'runningShortInstall')}{percent !== undefined ? ` ${Math.round(percent)}%` : ''}</span>;
    return problemLine ? <span className="market-action-queued">{running}{problemLine}</span> : running;
  }
  if (installed) {
    if (status?.url && status.status !== 'installing') {
      return (
        <a href={status.url} target="_blank" rel="noopener noreferrer" className="market-action" aria-label={market('openApp', { app: app.name })}>
          {translateInterface('med077f3d8125')}
        </a>
      );
    }
    return <span className="market-action-state">{status?.status === 'installing' ? translateInterface('m530bcc355f0a') : translateInterface('mf8b32f4e92bd')}</span>;
  }
  if (app.installBlocked) return null;
  return <Link href={getHref(app)} className="market-action" aria-label={market('getApp', { app: app.name })}>{market('get')}</Link>;
}

/**
 * A Trending card: the app's first screenshot (its icon on its category's tile when it has none), then its icon,
 * name, one line and one fact ("121K stars · rising fast"), and its action. The name is the link to its page; the
 * whole card answers to it.
 */
export function TrendingCard({ app, status, tile }: { app: MarketApp; status?: AppStatusInfo; tile?: Tile }) {
  const translateInterface = useInterfaceTranslations('interface');
  const market = useInterfaceTranslations('marketStore');
  const locale = useLocale();
  const installed = (status?.status ?? 'not-installed') !== 'not-installed';
  const blocked = installed ? null : installBlockedLabel(translateInterface, app);
  const shot = app.detail?.screenshots?.[0];
  const noShot = <span className="market-card-noshot" style={{ background: (tile || DEFAULT_TILE).bg }}><MarketIcon app={app} size={80} tile={tile} /></span>;
  const fact = trendFact(app.popularity);
  // The same words as the facts on an app page (`popularity.*`), with a compact number ("121K stars").
  const compact = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
  const counted = (count: number) => {
    const shown = compact.format(count);
    return { n: pluralNumber(count, shown), count: shown };
  };
  const factWords = fact ? [
    fact.stars !== undefined ? market('popularity.stars', counted(fact.stars)) : null,
    fact.downloads !== undefined ? market(fact.monthly ? 'popularity.downloadsMonthly' : 'popularity.downloads', counted(fact.downloads)) : null,
    fact.risingFast ? market('risingFast') : null,
  ].filter(Boolean).join(' · ') : '';
  return (
    <div className="market-trend" role="listitem" data-market-item>
      <span className="market-card-shot" aria-hidden>
        {shot ? <MarketPicture src={shot.url} fallback={noShot} /> : noShot}
      </span>
      <span className="market-trend-text">
        <MarketIcon app={app} size={48} tile={tile} />
        <span className="min-w-0 flex-1">
          <span className="market-card-name">
            <Link href={appHref(app)} className="market-item-link">{app.name}</Link>
            <SourceTag app={app} />
          </span>
          <span className="market-trend-line">{blocked ?? (app.tagline || app.description)}</span>
          {factWords && <span className="market-trend-fact">{factWords}</span>}
        </span>
        <AppAction app={app} status={status} />
      </span>
    </div>
  );
}

/** An app in a category's row: icon, name, one line, and its action. */
export function RowApp({ app, status, tile }: { app: MarketApp; status?: AppStatusInfo; tile?: Tile }) {
  const translateInterface = useInterfaceTranslations('interface');
  const installed = (status?.status ?? 'not-installed') !== 'not-installed';
  const blocked = installed ? null : installBlockedLabel(translateInterface, app);
  return (
    <div className="market-row-app" role="listitem" data-market-item>
      <MarketIcon app={app} size={56} tile={tile} />
      <span className="market-row-app-body">
        <span className="min-w-0 flex-1">
          <span className="market-card-name">
            <Link href={appHref(app)} className="market-item-link">{app.name}</Link>
            <SourceTag app={app} />
          </span>
          <span className={`market-row-app-line${blocked ? ' text-amber-700 dark:text-amber-500' : ''}`}>{blocked ?? (app.tagline || app.description)}</span>
        </span>
        <AppAction app={app} status={status} />
      </span>
    </div>
  );
}

/** A list that scrolls sideways: whether it is at its start or end, paging, and focus that scrolls to the item. */
function useScroller() {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: true, end: true });
  const measure = useCallback(() => {
    const element = ref.current;
    if (!element) return;
    const start = Math.abs(element.scrollLeft) < 4;
    const end = Math.abs(element.scrollLeft) + element.clientWidth >= element.scrollWidth - 4;
    setEdges((previous) => (previous.start === start && previous.end === end ? previous : { start, end }));
  }, []);
  useEffect(() => {
    measure();
    const element = ref.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [measure]);
  const page = (direction: 1 | -1) => {
    const element = ref.current;
    if (!element) return;
    const rtl = getComputedStyle(element).direction === 'rtl' ? -1 : 1;
    element.scrollBy({ left: direction * rtl * element.clientWidth * 0.9, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  };
  const reveal = (event: FocusEvent<HTMLDivElement>) => {
    const item = (event.target as HTMLElement).closest('[data-market-item]');
    if (item) item.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  };
  return { ref, edges, scrolls: !(edges.start && edges.end), measure, page, reveal };
}

/**
 * A section of the home that scrolls sideways: its heading (with "See all N" when it has one), then its big cards
 * (`cards`: Trending's, or a category's trending apps), then its apps as icons in up to three stacked lines
 * (`children`). The icons' back and forward buttons sit by the heading; the cards' sit on their pictures. Both show
 * only where a mouse cannot swipe, and only when the list scrolls.
 */
export function ScrollRow({ id, title, count, hint, onSeeAll, cards, wide, lines, children, large }: {
  id: string;
  title: string;
  count?: number;
  hint?: string;
  onSeeAll?: () => void;
  /** Big cards before the icons. */
  cards?: ReactNode;
  /** The cards are Trending's: wider, the edge of the next always in sight. */
  wide?: boolean;
  /** How many lines of icons the row stacks (`market-row`). */
  lines?: 1 | 2 | 3;
  children?: ReactNode;
  large?: boolean;
}) {
  const market = useInterfaceTranslations('marketStore');
  const { ref: iconsRef, edges: iconEdges, scrolls: iconsScroll, measure: measureIcons, page: pageIcons, reveal: revealIcon } = useScroller();
  const headingId = `market-row-${id}`;
  return (
    <section aria-labelledby={headingId} className="min-w-0 space-y-4">
      <div className="flex items-end justify-between gap-4">
        <div className="min-w-0">
          <h2 id={headingId} className={`${large ? 'text-2xl' : 'text-xl'} font-semibold tracking-tight`}>{title}</h2>
          {hint && <p className="mt-1 text-[14px] text-muted-foreground">{hint}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onSeeAll && count !== undefined && (
            <button type="button" className="settings-link mr-2" onClick={onSeeAll}>{market('seeAllCount', { count })}</button>
          )}
          {children && iconsScroll && (
            <>
              <button type="button" className="market-row-arrow" onClick={() => pageIcons(-1)} disabled={iconEdges.start}
                aria-label={market('scrollPrevious', { section: title })}><ChevronLeft aria-hidden /></button>
              <button type="button" className="market-row-arrow" onClick={() => pageIcons(1)} disabled={iconEdges.end}
                aria-label={market('scrollNext', { section: title })}><ChevronRight aria-hidden /></button>
            </>
          )}
        </div>
      </div>
      {cards && <CardStrip title={title} headingId={headingId} wide={wide} own={Boolean(children)}>{cards}</CardStrip>}
      {children && (
        <div ref={iconsRef} className="market-row" data-lines={lines} onScroll={measureIcons} onFocus={revealIcon} role="list"
          aria-labelledby={headingId}>
          {children}
        </div>
      )}
    </section>
  );
}

/**
 * Big cards that scroll sideways, with back and forward buttons on their pictures. In a section that also has icons
 * (`own`) the cards' list and buttons have their own names ("Next trending apps in Media"), so a screen reader or
 * voice control can tell them from the icons'.
 */
function CardStrip({ title, headingId, wide, own, children }: { title: string; headingId: string; wide?: boolean; own?: boolean; children: ReactNode }) {
  const market = useInterfaceTranslations('marketStore');
  const { ref, edges, measure, page, reveal } = useScroller();
  const label = own ? market('cardsList', { section: title }) : undefined;
  const previous = market(own ? 'scrollCardsPrevious' : 'scrollPrevious', { section: title });
  const next = market(own ? 'scrollCardsNext' : 'scrollNext', { section: title });
  return (
    <div className="market-cards">
      <div ref={ref} className="market-trending" data-wide={wide ? '' : undefined} onScroll={measure} onFocus={reveal}
        role="list" aria-labelledby={label ? undefined : headingId} aria-label={label}>
        {children}
      </div>
      {!edges.start && (
        <button type="button" className="market-row-arrow market-cards-arrow" data-side="start" onClick={() => page(-1)}
          aria-label={previous}><ChevronLeft aria-hidden /></button>
      )}
      {!edges.end && (
        <button type="button" className="market-row-arrow market-cards-arrow" data-side="end" onClick={() => page(1)}
          aria-label={next}><ChevronRight aria-hidden /></button>
      )}
    </div>
  );
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}
