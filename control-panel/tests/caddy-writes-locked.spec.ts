import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

// Each of these reads Caddy's whole config and writes it back with If-Match, and none takes the Caddy lock
// (`withCaddyMutation`) itself: the caller does. The Control Panel's startup reconciliation writes under the lock as
// soon as the Control Panel starts, which on a fresh install is while the first deploy runs; an unlocked write that
// read before it failed with Caddy's 412, and the first deploy with it.
const CADDY_WRITERS = new Set([
  'setDefaultRoute', 'ensurePingRoute', 'ensureHeaderStrippingRoute', 'ensureSetupHttpServer', 'ensureAdminListenerPinned',
  'ensurePointerInferenceRoutes', 'setDomain', 'migrateSystemUpstreamsToIPv4', 'reconcileManagedRoutes',
  'ensureIdentityRoute', 'setContainerRoute', 'removeRoute', 'loadCertificateIntoCaddy', 'setCaddyConfig', 'setConfig',
]);

const root = process.env.CONTROL_PANEL_ROOT ?? process.cwd();

function calleeName(call: ts.CallExpression): string | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  // `caddy.setDomain(...)`; another module's function of the same name (`spineClient.setConfig`) is not Caddy's.
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'caddy') {
    return callee.name.text;
  }
  return undefined;
}

/** Inside a function passed to `withCaddyMutation(...)`, or inside one of the named helpers. */
function locked(node: ts.Node, helpers: Set<string>): boolean {
  for (let at = node.parent; at; at = at.parent) {
    if ((ts.isArrowFunction(at) || ts.isFunctionExpression(at)) && ts.isCallExpression(at.parent)
      && calleeName(at.parent) === 'withCaddyMutation' && at.parent.arguments.includes(at)) return true;
    if (ts.isFunctionDeclaration(at) && at.name && helpers.has(at.name.text)) return true;
  }
  return false;
}

/** Every unlocked Caddy write in the source, as "line: call"; a call to a helper counts as a write. */
function unlockedWrites(file: string, helpers: string[] = [], source = readFileSync(join(root, file), 'utf8')): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const helperNames = new Set(helpers);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      const reload = name === 'execShell' && /caddy reload/.test(node.arguments.map((a) => a.getText(tree)).join(' '));
      if ((name && (CADDY_WRITERS.has(name) || helperNames.has(name))) || reload) {
        if (!locked(node, helperNames)) {
          found.push(`${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1}: ${node.expression.getText(tree)}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

test('first deploy and the infrastructure repair write Caddy only under the Caddy lock', () => {
  assert.deepEqual(unlockedWrites('src/lib/infrastructure/deployer.ts'), []);
});

test('a full restore writes Caddy only under the Caddy lock', () => {
  // replaceSetupContainerRoute removes and sets routes; its own callers hold the lock.
  assert.deepEqual(unlockedWrites('src/lib/backup/full-restore.ts', ['replaceSetupContainerRoute']), []);
});

test('the check finds an unlocked reload and an unlocked route write', () => {
  // The shape the first deploy's Caddy step had: the reload and the route writes outside the lock.
  const source = `
    async function step() {
      await execShell('youeye-caddy', 'caddy reload --config /etc/caddy/Caddyfile');
      await setDefaultRoute('youeye-control', 3000);
      await caddy.ensureHeaderStrippingRoute();
      await withCaddyMutation(async () => { await ensurePingRoute('youeye-control', 3000); });
      await withCaddyMutation(() => caddy.reconcileManagedRoutes(domain));
      await spineClient.setConfig(config);
    }`;
  assert.deepEqual(unlockedWrites('fixture.ts', [], source), [
    '3: execShell', '4: setDefaultRoute', '5: caddy.ensureHeaderStrippingRoute',
  ]);
});
