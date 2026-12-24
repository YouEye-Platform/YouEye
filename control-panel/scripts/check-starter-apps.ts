/**
 * Check the setup's starter apps against a Market checkout: every app of the list exists there, parses as a box
 * reads it from a market, its install asks nothing (`installQuestion`), and the Market's dictionary (`catalog.yaml`
 * `spaces` and `folders`) lets it have the household folders it uses (`folderProblems`, the box's own check).
 *
 *   node --import tsx scripts/check-starter-apps.ts <market checkout> [--ref <git ref>]
 *
 * With --ref, files are read from that git ref (git show) instead of the working tree.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { loadApp } from '../src/lib/market/app-format/compile';
import { parseCatalog } from '../src/lib/market/app-format/parse';
import { EMPTY_DICTIONARY, type HouseholdDictionary } from '../src/lib/market/household-dictionary';
import { folderProblems } from '../src/lib/market/market-findings';
import { installQuestion, STARTER_APP_IDS } from '../src/lib/setup/starter-apps';

const args = process.argv.slice(2);
const refIndex = args.indexOf('--ref');
const ref = refIndex >= 0 ? args.splice(refIndex, 2)[1] : undefined;
const repo = args[0];
if (!repo) {
  console.error('usage: check-starter-apps.ts <market checkout> [--ref <git ref>]');
  process.exit(2);
}

const list = (dir: string): string[] => {
  if (ref) {
    try {
      return execFileSync('git', ['-C', repo, 'ls-tree', '--name-only', `${ref}:${dir}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split('\n').filter(Boolean);
    } catch { return []; }
  }
  return existsSync(path.join(repo, dir)) ? readdirSync(path.join(repo, dir)) : [];
};
const read = (file: string) => ref
  ? execFileSync('git', ['-C', repo, 'show', `${ref}:${file}`], { encoding: 'utf8' })
  : readFileSync(path.join(repo, file), 'utf8');

// A checkout with no dictionary knows no household folders, as a box reads it.
function readDictionary(): HouseholdDictionary {
  if (!list('').includes('catalog.yaml')) return EMPTY_DICTIONARY;
  const catalog = parseCatalog(read('catalog.yaml'));
  return { spaces: catalog.spaces ?? {}, folders: catalog.folders ?? {} };
}
let dictionary: HouseholdDictionary;
try {
  dictionary = readDictionary();
} catch (error) {
  console.error(`catalog.yaml: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

let failures = 0;
const bundles = new Set(list('bundles'));
for (const appId of STARTER_APP_IDS) {
  try {
    if (bundles.has(appId)) throw new Error('it is a bundle, not an app');
    const dir = `apps/${appId}`;
    const files = list(dir);
    if (!files.includes('youeye-app.yaml')) throw new Error('the Market has no such app');
    const setups = Object.fromEntries(list(`${dir}/setup`).filter((name) => name.endsWith('.yaml'))
      .map((name) => [`setup/${name}`, read(`${dir}/setup/${name}`)]));
    const manifest = loadApp({ manifest: read(`${dir}/youeye-app.yaml`), setups }, { market: true });
    if (manifest.metadata.id !== appId) throw new Error(`its folder holds app "${manifest.metadata.id}"`);
    const question = installQuestion(manifest);
    if (question) throw new Error(question);
    const problems = folderProblems(manifest, dictionary);
    if (problems.length) throw new Error(problems.join('; '));
    console.log(`ok    ${appId} ${manifest.version}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL  ${appId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
console.log(failures ? `${failures} failed` : `all ${STARTER_APP_IDS.length} starter apps ask nothing and may use the folders they name`);
process.exit(failures ? 1 : 0);
