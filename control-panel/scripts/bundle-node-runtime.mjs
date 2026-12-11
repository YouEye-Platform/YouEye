import { createHash } from 'node:crypto';
import { copyFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Exact public Node release bytes, carried inside the signed application payload.
const version = '24.24.0';
const binarySHA256 = '33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f';
const licenseSHA256 = '0d3371e921ea91519c5fb046f169eb2fb3ac3a9cee53d06a7e87604425dc491b';
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
if (process.platform !== 'linux' || process.arch !== 'x64' || process.version !== `v${version}`) {
  throw new Error(`Standalone release packaging requires the pinned Linux x64 Node ${version} toolchain`);
}
const binary = realpathSync(process.execPath);
const license = join(dirname(fileURLToPath(import.meta.url)), 'node-LICENSE.txt');
if (sha(binary) !== binarySHA256 || sha(license) !== licenseSHA256) {
  throw new Error('Node runtime or retained upstream licence does not match the reviewed toolchain');
}
function findApp(root, depth = 0) {
  if (existsSync(join(root, 'server.js'))) return [root];
  if (depth >= 4) return [];
  return readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'node_modules' && e.name !== '.next')
    .flatMap((e) => findApp(join(root, e.name), depth + 1));
}
const roots = findApp(resolve(process.argv[2] || '.next/standalone'));
if (roots.length !== 1) throw new Error('Expected exactly one standalone application entrypoint');
const root = roots[0];
const runtime = join(root, '.youeye-runtime');
mkdirSync(runtime, { recursive: true });
copyFileSync(binary, join(runtime, 'node')); chmodSync(join(runtime, 'node'), 0o755);
copyFileSync(license, join(runtime, 'LICENSE'));
writeFileSync(join(runtime, 'manifest.json'), JSON.stringify({ schema: 'youeye.node-runtime.v1', version, platform: 'linux', architecture: 'x64', binarySHA256, licenseSHA256, source: `https://nodejs.org/dist/v${version}/node-v${version}-linux-x64.tar.xz` }, null, 2) + '\n');
const entry = join(root, 'server.js');
const generated = join(root, 'next-server.cjs');
const marker = '// youeye-pinned-node-launcher-v1';
if (!readFileSync(entry, 'utf8').startsWith(marker)) renameSync(entry, generated);
writeFileSync(entry, `${marker}
// The existing service entrypoint remains compatible with older installed readers.
// Only this launcher runs on the host Node; application code uses the signed runtime.
const { spawn } = require('node:child_process');
const { realpathSync } = require('node:fs');
const { join } = require('node:path');
const runtime = join(__dirname, '.youeye-runtime', 'node');
if (realpathSync(process.execPath) === realpathSync(runtime)) {
  // Every request carries its TCP peer as x-youeye-peer and whether it was forwarded as x-youeye-forwarded, replacing
  // any value the client sent: the one address an app behind its doorway cannot forge
  // (control-panel/src/lib/auth/client-address.ts).
  const http = require('node:http');
  process.env.YOUEYE_PEER_HEADER = '1';
  const createServer = http.createServer;
  http.createServer = function youeyeCreateServer(...args) {
    const at = args.findIndex((arg) => typeof arg === 'function');
    if (at >= 0) {
      const listener = args[at];
      args[at] = function youeyePeerListener(request, response) {
        request.headers['x-youeye-peer'] = (request.socket && request.socket.remoteAddress) || '';
        // Whether the client itself sent X-Forwarded-For/-Host (every Caddy route does), seen before Next adds its
        // own to every request (control-panel/src/lib/auth/peer.ts cameThroughProxy).
        const headers = request.headers;
        headers['x-youeye-forwarded'] = headers['x-forwarded-for'] !== undefined || headers['x-forwarded-host'] !== undefined ? '1' : '0';
        return listener.call(this, request, response);
      };
    }
    const server = createServer.apply(this, args);
    // Node cuts a request whose body is still arriving after requestTimeout (300 s by default) with a 408. An app
    // file of up to 1 GiB (control-panel/src/app/api/market/app-file/upload/route.ts) needs more than that on a slow
    // link, so the bound is 3 hours (1 GiB at about 1 Mbit/s); the upload route ends one that stalls for 2 minutes,
    // and headersTimeout still bounds the headers. A server made with its own requestTimeout keeps it.
    const options = args.find((arg) => arg && typeof arg === 'object');
    if (!options || options.requestTimeout === undefined) server.requestTimeout = 3 * 60 * 60 * 1000;
    return server;
  };
  require('./next-server.cjs');
} else {
  const child = spawn(runtime, [__filename, ...process.argv.slice(2)], { stdio: 'inherit', env: process.env });
  const terminate = () => child.kill('SIGTERM');
  const interrupt = () => child.kill('SIGINT');
  process.on('SIGTERM', terminate); process.on('SIGINT', interrupt);
  child.once('error', () => { console.error('The signed application runtime could not start'); process.exitCode = 1; });
  child.once('exit', (code, signal) => {
    process.removeListener('SIGTERM', terminate); process.removeListener('SIGINT', interrupt);
    if (signal) process.kill(process.pid, signal); else process.exitCode = code ?? 1;
  });
}
`);
console.log(`Bundled verified Node ${version} and its upstream licence`);
