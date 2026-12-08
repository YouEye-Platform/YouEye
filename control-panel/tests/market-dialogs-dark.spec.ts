import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

// The Market's install, install-from-URL and uninstall dialogs and setup's last step ("All set!") follow the theme:
// colours come from the theme tokens (background, foreground, muted, border, primary, destructive), and a palette
// colour kept for a status (green for done, amber for a warning) carries its own dark: partner in the same class list.
const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const files = [
  'src/components/market/install-dialog.tsx',
  'src/components/market/install-from-url-dialog.tsx',
  'src/components/market/uninstall-dialog.tsx',
  'src/components/setup/SetupDnsExplainer.tsx',
  'src/components/setup/DnsCheckNotice.tsx',
  'src/app/setup-complete/layout.tsx',
  'src/app/setup-complete/page.tsx',
];

const palette = /(?<![\w:-])(?:text|bg|border|ring|from|to)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:\/\d+)?/g;

function classLists(source: string): string[] {
  return [...source.matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\}|\{\s*'([^']*)'|\{\s*"([^"]*)")/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4])
    .concat([...source.matchAll(/'([^'\n]*(?:border|bg|text)-[^'\n]*)'/g)].map((m) => m[1]));
}

test('the install and uninstall dialogs and "All set!" use no light-only colour', () => {
  for (const file of files) {
    const source = readFileSync(join(root, file), 'utf8');
    assert.doesNotMatch(source, /\bbg-white\b|\btext-black\b/, file);
    for (const list of classLists(source)) {
      // A command block dark in both themes (a 900/950 background under 100-300 text) reads the same in either.
      if (/(?<![\w:-])bg-\w+-9[05]0\b/.test(list) && /(?<![\w:-])text-\w+-[123]00\b/.test(list)) continue;
      const light = (list.match(palette) ?? []);
      for (const colour of light) {
        const kind = colour.split('-')[0];
        assert.match(list, new RegExp(`dark:${kind}-`), `${file}: "${colour}" has no dark: ${kind} in "${list}"`);
      }
      assert.doesNotMatch(list, /(?<![\w:-])(?:text|bg|border)-gray-\d/, `${file}: gray is a light-only colour, use a theme token: "${list}"`);
    }
  }
});

test('setup-complete sits in the first-run shell, whose tokens have a dark set', () => {
  assert.match(readFileSync(join(root, 'src/app/setup-complete/layout.tsx'), 'utf8'), /className="onboarding-shell first-run-page"/);
  const css = readFileSync(join(root, 'src/app/globals.css'), 'utf8');
  const light = new Set([...css.matchAll(/^\s*(--first-run-[\w-]+):/gm)].map((m) => m[1]));
  const darkBlock = /\.dark \.onboarding-shell \{([^}]*)\}/.exec(css)?.[1] ?? '';
  const dark = new Set([...darkBlock.matchAll(/(--first-run-[\w-]+):/g)].map((m) => m[1]));
  for (const token of light) assert.ok(dark.has(token), `${token} has no dark value`);
});
