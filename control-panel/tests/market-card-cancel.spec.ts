/**
 * A Market card's action while its app's install or update waits its turn (`AppAction` in
 * components/market/market-rows.tsx): Cancel that did not go says why on the card ("It could not be cancelled",
 * "It has already started…"), also once the job runs; a later job of the app starts clean.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const messages = JSON.parse(readFileSync(join(root, 'messages/en.json'), 'utf8'));

interface Job { id: string; state: string; kind: string; name: string; cancellable: boolean; progress?: { progress?: number } }

function card() {
  const slots: unknown[] = [];
  let index = 0;
  const world = { job: null as Job | null, answer: null as string | null, cancelled: [] as string[] };
  const fakeReact = {
    ...React,
    useState: (initial: unknown) => {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = initial;
      return [slots[slot], (next: unknown) => { slots[slot] = next; }];
    },
  };
  const stub = () => null;
  const output = ts.transpileModule(readFileSync(join(root, 'src/components/market/market-rows.tsx'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    fileName: 'market-rows.tsx',
  }).outputText;
  const dependencies: Record<string, unknown> = {
    react: fakeReact,
    'react/jsx-runtime': jsxRuntime,
    'next/link': { default: stub },
    'lucide-react': { ChevronLeft: stub, ChevronRight: stub },
    'next-intl': {
      useLocale: () => 'en',
      useTranslations: (namespace: string) => (key: string, values: Record<string, unknown> = {}) =>
        String(messages[namespace]?.[key] ?? key).replace(/\{(\w+)\}/g, (_m: string, name: string) => String(values[name] ?? '')),
    },
    '@/lib/market/home-order': { trendFact: () => null },
    '@/lib/market/popularity-view': { pluralNumber: () => '' },
    '@/components/market/update-blocked': { installBlockedLabel: () => null },
    '@/components/market/market-parts': { DEFAULT_TILE: {}, MarketIcon: stub, MarketPicture: stub, SourceTag: stub, appHref: () => '/market/app' },
    '@/components/market/app-queue-status': {
      useAppJob: () => world.job,
      useCancelAppJob: () => async (job: Job) => { world.cancelled.push(job.id); return world.answer; },
      useWaitingText: () => () => 'Waiting, after Immich',
    },
  };
  const exports: Record<string, any> = {};
  new Function('require', 'exports', output)((name: string) => {
    if (!(name in dependencies)) throw new Error(`Unexpected test dependency: ${name}`);
    return dependencies[name];
  }, exports);
  const app = { id: 'memos', name: 'Memos' };
  const tree = () => { index = 0; return exports.AppAction({ app, status: { status: 'installed' } }); };
  return { world, tree, html: () => renderToStaticMarkup(tree()) };
}

function button(node: any): any {
  if (!React.isValidElement(node)) return Array.isArray(node) ? node.map(button).find(Boolean) ?? null : null;
  const element = node as React.ReactElement<any>;
  if (element.type === 'button') return element;
  return button(element.props.children);
}

test('a Cancel that did not go says why on the card, and still does once the job runs', async () => {
  const c = card();
  c.world.job = { id: 'job-a', state: 'waiting', kind: 'update', name: 'Memos', cancellable: true };
  assert.match(c.html(), /Waiting/);
  assert.doesNotMatch(c.html(), /market-action-problem/);
  // The request failed: the job still waits, and the card says so next to Cancel.
  c.world.answer = messages.appQueue.cancelFailed;
  await button(c.tree()).props.onClick();
  assert.deepEqual(c.world.cancelled, ['job-a']);
  assert.match(c.html(), /class="market-action-problem" role="status">It could not be cancelled\. Try again\.</);
  // Pressed again: it had started meanwhile. The card shows the update running, with the answer.
  c.world.answer = messages.appQueue.cancelTooLate;
  await button(c.tree()).props.onClick();
  c.world.job = { ...c.world.job, state: 'running', progress: { progress: 40 } };
  const running = c.html();
  assert.match(running, /40%/);
  assert.match(running, /It has already started, so it can no longer be cancelled\./);
  // A later job of the app starts clean.
  c.world.job = { id: 'job-b', state: 'waiting', kind: 'update', name: 'Memos', cancellable: true };
  assert.doesNotMatch(c.html(), /market-action-problem/);
});

test('a Cancel that went leaves no message', async () => {
  const c = card();
  c.world.job = { id: 'job-a', state: 'waiting', kind: 'install', name: 'Memos', cancellable: true };
  c.world.answer = null;
  await button(c.tree()).props.onClick();
  assert.doesNotMatch(c.html(), /market-action-problem/);
});

test('the waiting note keeps a too-late Cancel\'s answer once the job runs (Settings and the app page pass it the running job too)', async () => {
  const slots: unknown[] = [];
  let index = 0;
  const fakeReact = {
    ...React,
    useState: (initial: unknown) => {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = initial;
      return [slots[slot], (next: unknown) => { slots[slot] = next; }];
    },
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  };
  const output = ts.transpileModule(readFileSync(join(root, 'src/components/market/app-queue-status.tsx'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    fileName: 'app-queue-status.tsx',
  }).outputText;
  const status = 409;
  const dependencies: Record<string, unknown> = {
    react: fakeReact,
    'react/jsx-runtime': jsxRuntime,
    'lucide-react': { Clock: () => null, Loader2: () => null },
    'next-intl': {
      useTranslations: (namespace: string) => (key: string, values: Record<string, unknown> = {}) =>
        String(messages[namespace]?.[key] ?? key).replace(/\{(\w+)\}/g, (_m: string, name: string) => String(values[name] ?? '')),
    },
    '@/components/ui/button': { Button: (props: Record<string, unknown>) => React.createElement('button', props) },
    '@/lib/api-client': { authenticatedFetch: async () => new Response(null, { status }) },
  };
  const exports: Record<string, any> = {};
  new Function('require', 'exports', output)((name: string) => {
    if (!(name in dependencies)) throw new Error(`Unexpected test dependency: ${name}`);
    return dependencies[name];
  }, exports);
  const render = (job: Job) => { index = 0; return exports.QueuedNote({ job }); };
  const waiting = { id: 'job-a', state: 'waiting', kind: 'update', name: 'Memos', cancellable: true } as Job;
  const tree = render(waiting);
  // Cancel is the Button component here: find it by its onClick.
  const find = (node: any): any => {
    if (Array.isArray(node)) return node.map(find).find(Boolean) ?? null;
    if (!React.isValidElement(node)) return null;
    const props = (node as React.ReactElement<any>).props;
    return typeof props.onClick === 'function' ? node : find(props.children);
  };
  await (find(tree) as React.ReactElement<any>).props.onClick();
  const running = renderToStaticMarkup(render({ ...waiting, state: 'running' }) ?? React.createElement('i'));
  assert.match(running, /It has already started, so it can no longer be cancelled\./);
  // Another job of the app: nothing.
  assert.equal(render({ ...waiting, id: 'job-b', state: 'running' }), null);
});
