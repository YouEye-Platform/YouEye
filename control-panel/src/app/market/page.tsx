'use client';

import { useTranslations as useInterfaceTranslations } from "next-intl";
import { useState, useEffect, useCallback, useMemo, type CSSProperties } from 'react';
import Link from 'next/link';
import { AlertCircle, Download, Loader2, Search, Store, X } from 'lucide-react';
import type { MarketApp, AppStatusInfo, MarketCategory, MarketCuration, MarketBundle } from '@/lib/market/types';
import { Button } from '@/components/ui/button';
import { AppCard, MarketIcon, categoryLookup, lucideByName } from '@/components/market/market-parts';
import { byPopularity } from '@/lib/market/popularity-view';
import { BundleAdoption, BundlePinToDrawer, BundleProblems, useBundleInstall } from '@/components/market/bundle-install';
import { RowApp, ScrollRow, TrendingCard } from '@/components/market/market-rows';
import { categoryParts, rowLines, trendingApps } from '@/lib/market/home-order';

/**
 * The Market: finding and installing apps. What an installed app does on this server (its health, updates, access
 * and data) is on its page in Settings → Apps; the Market only says it is installed and opens it.
 *
 * Home: Trending leads (the apps rising fastest by the market's popularity, each at work in its first screenshot),
 * then the categories, each its own trending apps as big cards and the rest of its apps as icons in rows that scroll
 * sideways (by popularity, by name without it). The apps built for YouEye, the bundles and the catalog's collections
 * come after the first categories (`BUILT_FOR_AFTER`). A category's "See all", a chip or a search shows a full grid.
 * Search and the category are in the address (?q=, ?category=), so they survive back and reload.
 */

/** How many categories come before the apps built for YouEye: lower on the home, not at its top. */
const BUILT_FOR_AFTER = 2;

export default function MarketPage() {
  const translateInterface = useInterfaceTranslations("interface");
  const market = useInterfaceTranslations("marketStore");

  const [apps, setApps] = useState<MarketApp[]>([]);
  const [categoryDefs, setCategoryDefs] = useState<MarketCategory[]>([]);
  const [curation, setCuration] = useState<MarketCuration | null>(null);
  const [bundles, setBundles] = useState<MarketBundle[]>([]);
  const [statuses, setStatuses] = useState<Record<string, AppStatusInfo>>({});
  const [sourceCount, setSourceCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [catalogWarnings, setCatalogWarnings] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  // 'all', a category id, or 'added' (apps added by address).
  const [category, setCategory] = useState<string>('all');

  const fetchCatalog = useCallback(async () => {
    try {
      const res = await fetch('/api/market/catalog');
      if (!res.ok) throw new Error(translateInterface("m8888c9ac53d1"));
      const data = await res.json();
      setApps(data.apps || []);
      setCatalogWarnings(Array.isArray(data.warnings) ? data.warnings.map((warning: { message: string }) => warning.message) : []);
      setCategoryDefs(Array.isArray(data.categories) ? data.categories : []);
      setCuration(data.curation ?? null);
      setBundles(Array.isArray(data.bundles) ? data.bundles : []);
      setError(null);
    } catch (err) {
      console.error('[Market] catalog load failed', err);
      setError(translateInterface("m8888c9ac53d1"));
    }
  }, [translateInterface]);

  const fetchStatuses = useCallback(async () => {
    try {
      const res = await fetch('/api/market/status');
      if (!res.ok) return;
      const data = await res.json();
      const map: Record<string, AppStatusInfo> = {};
      for (const s of data.apps || []) map[s.appId] = s;
      setStatuses(map);
    } catch (err) {
      console.error('[Market] status load failed', err);
    }
  }, []);

  const fetchSourceCount = useCallback(async () => {
    try {
      const res = await fetch('/api/market/source');
      if (!res.ok) return;
      const data = await res.json();
      const list = data.sources?.length ? data.sources : data.source ? [data.source] : [];
      setSourceCount(list.filter((s: { enabled?: boolean }) => s.enabled !== false).length || list.length);
    } catch (err) {
      console.error('[Market] source count load failed', err);
    }
  }, []);

  // A bundle's install reads the apps' state again when it ends.
  const bundleFinished = useCallback(() => Promise.all([fetchStatuses(), fetchCatalog()]), [fetchStatuses, fetchCatalog]);
  const { installingBundle, bundleMsg, bundleResult, bundleAdoption, setBundleAdoption, startBundleInstall, handleInstallBundle } = useBundleInstall(bundleFinished);

  useEffect(() => {
    setLoading(true);
    Promise.all([fetchCatalog(), fetchStatuses(), fetchSourceCount()]).finally(() => setLoading(false));
    const interval = setInterval(fetchStatuses, 15_000);
    return () => clearInterval(interval);
  }, [fetchCatalog, fetchStatuses, fetchSourceCount]);

  // Search and category from the address (?q=, ?category=; ?tag= from older links is a search).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const q = params.get('q') ?? params.get('tag');
    if (q) setSearch(q);
    const c = params.get('category');
    if (c) setCategory(c);
  }, []);
  useEffect(() => {
    const params = new URLSearchParams();
    if (search.trim()) params.set('q', search.trim());
    if (category !== 'all') params.set('category', category);
    const query = params.toString();
    const next = `${window.location.pathname}${query ? `?${query}` : ''}`;
    if (next !== `${window.location.pathname}${window.location.search}`) window.history.replaceState(window.history.state, '', next);
  }, [search, category]);

  const categories = useMemo(() => categoryLookup(categoryDefs), [categoryDefs]);

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-7 w-7 animate-spin text-muted-foreground" />
      </div>
    );
  }

  /* ── derived ── */

  const isInstalled = (app: MarketApp) => (statuses[app.id]?.status || 'not-installed') !== 'not-installed';

  // One entry per app: the official Market's comes first when another source lists the same id.
  const unique = (() => {
    const seen = new Set<string>();
    return [...apps]
      .sort((a, b) => Number(a.sourceId !== 'official') - Number(b.sourceId !== 'official'))
      .filter((app) => {
        const key = `${app.itemKind || 'app'}:${app.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  })();
  const byId = (ids?: string[]) => (ids ?? []).map((id) => unique.find((app) => app.id === id)).filter((app): app is MarketApp => !!app);

  const query = search.trim().toLowerCase();
  const matches = (app: MarketApp) => !query || [app.name, app.tagline, app.description, app.category && categories.label(app.category), app.developer, app.sourceName, ...(app.tags || [])]
    .filter(Boolean).join(' ').toLowerCase().includes(query);
  // Apps added by address or from a file, every one: an added app whose id an official app also has is still listed
  // here (the one-per-id list above keeps the official copy).
  const added = apps.filter((app) => app.sourceId?.startsWith('direct:') || app.sourceId?.startsWith('file:'));
  const usedCategories = Array.from(new Set(unique.map((app) => app.category || 'other')))
    .sort((a, b) => categories.order(a) - categories.order(b) || a.localeCompare(b));

  const browsing = !!query || category !== 'all';
  // A category, and every app without a search, in the market's popularity order (apps without a score after the
  // others, by name); search results by name.
  const listed = (category === 'added' ? added : unique)
    .filter(matches)
    .filter((app) => category === 'all' || category === 'added' || (app.category || 'other') === category)
    .sort(query ? (a, b) => a.name.localeCompare(b.name) : byPopularity);

  // Curation (only decoration: without it the plain rows show): the apps built for YouEye (shown large), and the
  // catalog's collections. Nothing is "featured" unless the catalog says so.
  const builtFor = curation?.spotlight?.apps?.length ? byId(curation.spotlight.apps) : unique.filter((app) => app.integration === 'native');
  const builtForTitle = curation?.spotlight?.title || translateInterface("m0fffd883a159");
  const collections = (curation?.collections ?? []).map((c) => ({ id: c.id, label: c.label, apps: byId(c.apps) }))
    .filter((collection) => collection.apps.length > 0);
  // Trending: by the market's trend (its score until it knows the trend); hidden when the market gives neither.
  const trending = trendingApps(unique);
  const bundleCards = bundles.map((b) => ({ ...b, memberApps: byId(b.members) })).filter((b) => b.memberApps.length > 0);
  const appName = (id: string) => apps.find((app) => app.id === id)?.name || id;
  const shelves = usedCategories
    .map((id) => ({ id, apps: unique.filter((app) => (app.category || 'other') === id).sort(byPopularity) }))
    .filter((shelf) => shelf.apps.length > 0);
  const card = (app: MarketApp, size?: 'large') => (
    <AppCard key={`${app.id}-${app.sourceId ?? ''}`} app={app} installed={isInstalled(app)} tile={categories.tile(app.category)} size={size} />
  );
  const rowApp = (app: MarketApp) => (
    <RowApp key={`${app.id}-${app.sourceId ?? ''}`} app={app} status={statuses[app.id]} tile={categories.tile(app.category)} />
  );
  const trendCard = (app: MarketApp) => (
    <TrendingCard key={`${app.id}-${app.sourceId ?? ''}`} app={app} status={statuses[app.id]} tile={categories.tile(app.category)} />
  );
  const seeAll = (id: string) => { setCategory(id); window.scrollTo({ top: 0 }); };
  // A category: its trending apps as big cards, then the rest of its apps as icons.
  const categoryRow = (shelf: { id: string; apps: MarketApp[] }) => {
    const { lead, rest } = categoryParts(shelf.apps);
    return (
      <ScrollRow key={shelf.id} id={`category-${shelf.id}`} title={categories.label(shelf.id)} count={shelf.apps.length}
        onSeeAll={shelf.apps.length > 6 ? () => seeAll(shelf.id) : undefined}
        cards={lead.length > 0 ? lead.map(trendCard) : undefined} lines={rowLines(rest.length)}>
        {rest.length > 0 ? rest.map(rowApp) : undefined}
      </ScrollRow>
    );
  };

  return (
    <div className="mx-auto max-w-[1120px] pb-20">
      <header className="flex flex-col gap-5 pb-8 md:flex-row md:items-end md:justify-between md:gap-10">
        <div className="min-w-0">
          <h1 className="text-[2.125rem] font-semibold leading-[1.1] tracking-[-0.02em] text-foreground md:text-[2.5rem]">{translateInterface("m5238d9bd03d5")}</h1>
          <p className="mt-2 max-w-[34rem] text-[15px] leading-relaxed text-muted-foreground">{market("subtitle")}</p>
        </div>
        <div className="market-search md:max-w-[22rem]">
          <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={market("searchPlaceholder")} aria-label={translateInterface("ma10a36fa1098")} />
          {search && (
            <button type="button" onClick={() => setSearch('')} aria-label={market("clearSearch")}
              className="absolute right-2 top-1/2 flex size-9 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground hover:bg-background hover:text-foreground">
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </header>

      {error && (
        <div role="alert" className="mb-8 flex items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
          <AlertCircle className="h-4 w-4 shrink-0" /> {error}
        </div>
      )}
      {catalogWarnings.length > 0 && (
        <details className="settings-details mb-6 text-[13px]">
          <summary><AlertCircle className="mr-1.5 h-3.5 w-3.5 text-amber-600" aria-hidden />{market("someMissing", { count: catalogWarnings.length })}</summary>
          <ul className="mt-1 list-disc space-y-0.5 pl-9 text-muted-foreground">
            {catalogWarnings.map((warning, index) => <li key={index}>{warning}</li>)}
          </ul>
        </details>
      )}

      <nav aria-label={market("categories")} className="market-chips mb-10">
        <button type="button" aria-pressed={category === 'all'} className="market-chip" onClick={() => setCategory('all')}>{translateInterface("ma52ace420f21")}</button>
        {usedCategories.map((id) => {
          const CategoryIcon = lucideByName(categories.icon(id));
          return (
            <button key={id} type="button" aria-pressed={category === id} className="market-chip" onClick={() => setCategory(id)}>
              <CategoryIcon className="h-3.5 w-3.5" aria-hidden />{categories.label(id)}
            </button>
          );
        })}
        {added.length > 0 && (
          <button type="button" aria-pressed={category === 'added'} className="market-chip" onClick={() => setCategory('added')}>
            {market("addedByAddress")} <span className="tabular-nums opacity-70">{added.length}</span>
          </button>
        )}
      </nav>

      {browsing ? (
        <section aria-labelledby="market-results" className="space-y-6">
          <h2 id="market-results" className="text-xl font-semibold tracking-tight">
            {query ? market("results", { query: search.trim() }) : category === 'added' ? market("addedByAddress") : categories.label(category)}
            <span className="ml-2 font-normal text-muted-foreground tabular-nums">{listed.length}</span>
          </h2>
          {listed.length === 0 ? (
            <div className="rounded-2xl border border-dashed py-16 text-center">
              <Store className="mx-auto mb-3 h-9 w-9 text-muted-foreground/50" aria-hidden />
              <p className="text-[15px] text-muted-foreground">{apps.length === 0 ? translateInterface("mc0d5412c5745") : query ? market("noResults", { query: search.trim() }) : translateInterface("mecb17af93f66")}</p>
              {apps.length > 0 && (
                <Button variant="outline" className="mt-5 rounded-full" onClick={() => { setSearch(''); setCategory('all'); }}>{market("showAll")}</Button>
              )}
            </div>
          ) : (
            <div className="market-results">{listed.map((app) => card(app))}</div>
          )}
        </section>
      ) : (
        <div className="space-y-14 md:space-y-16">
          {trending.length > 0 && (
            <ScrollRow id="trending" title={market("trending")} hint={market("trendingHint")} large wide cards={trending.map(trendCard)} />
          )}

          {/* The first categories, then what is built for YouEye, the bundles and the collections, then the other
              categories. */}
          {shelves.slice(0, BUILT_FOR_AFTER).map(categoryRow)}

          {builtFor.length > 0 && (
            <section aria-labelledby="market-pick-built-for" className="space-y-5">
              <div>
                <h2 id="market-pick-built-for" className="text-xl font-semibold tracking-tight">{builtForTitle}</h2>
                <p className="mt-1 text-[14px] text-muted-foreground">{market("builtForHint")}</p>
              </div>
              <div className="market-shelf market-shelf-large" style={{ '--market-cols': Math.min(3, builtFor.length) } as CSSProperties}>
                {builtFor.map((app) => card(app, 'large'))}
              </div>
            </section>
          )}

          {bundleCards.length > 0 && (
            <section aria-labelledby="market-bundles" className="space-y-5">
              <div>
                <h2 id="market-bundles" className="text-xl font-semibold tracking-tight">{translateInterface("mff042b6ded4e")}</h2>
                <p className="mt-1 text-[14px] text-muted-foreground">{translateInterface("m303e7cf98fb4")}</p>
              </div>
              <ul className="settings-group">
                {bundleCards.map((b) => {
                  const busy = installingBundle === b.id;
                  return (
                    <li key={b.id} className="settings-item">
                      <span className="flex shrink-0 -space-x-2" aria-hidden>
                        {b.memberApps.map((app) => <span key={app.id} className="rounded-[10px] ring-2 ring-card"><MarketIcon app={app} size={40} tile={categories.tile(app.category)} /></span>)}
                      </span>
                      <span className="settings-item-text">
                        <span className="settings-item-label">{b.name}</span>
                        <span className="settings-item-hint">{busy && bundleMsg ? bundleMsg : (b.setupSummary || b.description)}</span>
                      </span>
                      <Button className="rounded-full" onClick={() => startBundleInstall(b, b.memberApps)}
                        disabled={installingBundle !== null || bundleAdoption !== null || b.sourceNotAccepted === true}
                        title={b.sourceNotAccepted ? translateInterface("m8ba391628be0") : undefined}>
                        {busy ? <Loader2 className="animate-spin" /> : <Download />}
                        {busy ? translateInterface("m530bcc355f0a") : translateInterface("me860b43c8a66")}
                      </Button>
                      {bundleResult?.bundleId === b.id && bundleResult.failed && !busy && bundleResult.problems.length === 0 && (
                        <span role="alert" className="basis-full text-[13px] text-destructive [overflow-wrap:anywhere]">{bundleResult.message}</span>
                      )}
                      {bundleResult?.bundleId === b.id && bundleResult.problems.length > 0 && (
                        <BundleProblems problems={bundleResult.problems} appName={appName} />
                      )}
                      {bundleResult?.bundleId === b.id && bundleResult.installed.length > 0 && (
                        <div className="basis-full"><BundlePinToDrawer result={bundleResult} memberApps={b.memberApps} /></div>
                      )}
                      {bundleAdoption?.bundleId === b.id && (
                        <BundleAdoption adoption={bundleAdoption} onChange={setBundleAdoption}
                          onInstall={() => handleInstallBundle(b.id, bundleAdoption.sourceId, bundleAdoption.adopt)}
                          onCancel={() => setBundleAdoption(null)} />
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {collections.map((collection) => (
            <ScrollRow key={collection.id} id={`collection-${collection.id}`} title={collection.label} lines={rowLines(collection.apps.length)}>
              {collection.apps.map(rowApp)}
            </ScrollRow>
          ))}
          {shelves.slice(BUILT_FOR_AFTER).map(categoryRow)}
        </div>
      )}

      <p className="mt-16 text-center text-[13px] text-muted-foreground">
        {translateInterface("connectedMarkets", { count: sourceCount })}
        <Link href="/market/sources" className="font-medium text-primary hover:underline">{translateInterface("mb00d1920b294")}</Link>
      </p>
    </div>
  );
}
