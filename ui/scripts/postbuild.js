/**
 * Post-build script for YE-UI
 *
 * Handles:
 * 1. Copy .next/static to standalone folder (CSS, JS chunks)
 * 2. Copy public folder to standalone folder (fonts, icons)
 * 3. Fix pnpm node_modules structure for deployment
 */

const fs = require('fs');
const path = require('path');

const rootDir = path.join(__dirname, '..');
const standaloneContainer = path.join(rootDir, '.next', 'standalone');
const standalonePath = fs.existsSync(path.join(standaloneContainer, 'ui', 'server.js'))
  ? path.join(standaloneContainer, 'ui') : standaloneContainer;
const staticSrc = path.join(rootDir, '.next', 'static');
const staticDest = path.join(standalonePath, '.next', 'static');
const publicSrc = path.join(rootDir, 'public');
const publicDest = path.join(standalonePath, 'public');

function copyRecursive(src, dest, resolveSymlinks = false) {
  if (!fs.existsSync(src)) {
    console.log(`Source does not exist: ${src}`);
    return;
  }

  let stat = resolveSymlinks ? fs.statSync(src) : fs.lstatSync(src);

  if (fs.lstatSync(src).isSymbolicLink() && resolveSymlinks) {
    const realPath = fs.realpathSync(src);
    stat = fs.statSync(realPath);
    src = realPath;
  }

  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    const items = fs.readdirSync(src);
    for (const item of items) {
      copyRecursive(path.join(src, item), path.join(dest, item), resolveSymlinks);
    }
  } else if (stat.isSymbolicLink()) {
    const realPath = fs.realpathSync(src);
    copyRecursive(realPath, dest, true);
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

// Step 1: Merge static assets (fonts, build manifests) WITHOUT overwriting existing files.
// Next.js standalone already generates a correct .next/static with matching chunk hashes.
// Overwriting it with the build .next/static breaks the server's internal file allowlist.
console.log('Merging .next/static into standalone (preserving existing files)...');
function mergeDir(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  const items = fs.readdirSync(src);
  for (const item of items) {
    const srcPath = path.join(src, item);
    const destPath = path.join(dest, item);
    const stat = fs.lstatSync(srcPath);
    if (stat.isDirectory()) {
      mergeDir(srcPath, destPath);
    } else if (!fs.existsSync(destPath)) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}
mergeDir(staticSrc, staticDest);
console.log('Done merging static assets');

// Step 2: Copy public folder
console.log('Copying public/ to standalone...');
if (fs.existsSync(publicSrc)) {
  if (fs.existsSync(publicDest)) {
    fs.rmSync(publicDest, { recursive: true });
  }
  copyRecursive(publicSrc, publicDest);
  console.log('Done copying public folder');
} else {
  console.log('No public/ folder found, skipping');
}
// The image's fontconfig file (FONTCONFIG_FILE, .youeye/build/ui): the fonts in public/fonts, beside it.
fs.copyFileSync(path.join(rootDir, 'fontconfig', 'fonts.conf'), path.join(standalonePath, 'fonts.conf'));
for (const legalFile of ['LICENSE', 'TRADEMARK.md', 'THIRD_PARTY_NOTICES.txt']) {
  fs.copyFileSync(path.join(rootDir, '..', legalFile), path.join(standalonePath, legalFile));
}
console.log('Done copying legal notices');

// Step 3: Fix pnpm node_modules structure
console.log('Fixing pnpm modules...');
const nodeModulesPath = path.join(standalonePath, 'node_modules');
const pnpmNodeModulesPath = path.join(nodeModulesPath, '.pnpm', 'node_modules');

if (!fs.existsSync(pnpmNodeModulesPath)) {
  console.log('No .pnpm/node_modules found, skipping fix');
} else {
  const packages = fs.readdirSync(pnpmNodeModulesPath);
  for (const pkg of packages) {
    const srcPath = path.join(pnpmNodeModulesPath, pkg);
    const destPath = path.join(nodeModulesPath, pkg);
    if (fs.existsSync(destPath)) continue;
    console.log(`  Copying ${pkg}...`);
    copyRecursive(srcPath, destPath, true);
  }
  console.log('Done fixing pnpm modules');
}

// Step 4: Resolve symlinks in node_modules
console.log('Resolving symlinks in node_modules...');
function resolveSymlinksInDir(dir) {
  if (!fs.existsSync(dir)) return;
  const items = fs.readdirSync(dir);
  for (const item of items) {
    const itemPath = path.join(dir, item);
    if (item === '.pnpm') continue;
    try {
      const lstat = fs.lstatSync(itemPath);
      if (lstat.isSymbolicLink()) {
        const realPath = fs.realpathSync(itemPath);
        console.log(`  Resolving ${item}...`);
        fs.unlinkSync(itemPath);
        copyRecursive(realPath, itemPath, true);
      } else if (lstat.isDirectory() && item.startsWith('@')) {
        resolveSymlinksInDir(itemPath);
      }
    } catch (err) {
      console.log(`  Error resolving ${item}: ${err.message}`);
    }
  }
}
resolveSymlinksInDir(nodeModulesPath);
console.log('Done resolving symlinks');

// Step 5: Copy hoisted monorepo dependencies that standalone misses
// In a pnpm monorepo, some deps are hoisted to the workspace root and
// not included in the standalone output. Next.js trace sometimes copies
// only package.json without the actual code — check for real content.
const workspaceRoot = path.join(rootDir, '..');
const workspaceModules = path.join(workspaceRoot, 'node_modules');
const localModules = path.join(rootDir, 'node_modules');

function hasCodeContent(dir) {
  try {
    const items = fs.readdirSync(dir);
    // A properly installed package has both code AND package.json.
    // Next.js standalone trace sometimes copies only dist/ without package.json,
    // which makes `require('next')` fail at runtime.
    if (!items.includes('package.json')) return false;
    return items.some(i => i === 'dist' || i === 'cjs' || i === 'esm' || i === 'lib' || i.endsWith('.js') || i.endsWith('.mjs'));
  } catch { return false; }
}

// Find a package inside pnpm's versioned store directories
// e.g. .pnpm/@swc+helpers@0.5.15/node_modules/@swc/helpers/
function findInPnpmStore(pkgName, pnpmDirs) {
  const storePrefix = pkgName.replace('/', '+');
  for (const pnpmDir of pnpmDirs) {
    if (!fs.existsSync(pnpmDir)) continue;
    try {
      const entries = fs.readdirSync(pnpmDir)
        .filter(e => e.startsWith(storePrefix + '@'))
        .sort().reverse();
      for (const entry of entries) {
        const candidate = path.join(pnpmDir, entry, 'node_modules', ...pkgName.split('/'));
        if (fs.existsSync(candidate) && hasCodeContent(candidate)) return candidate;
      }
    } catch { /* ignore */ }
  }
  return null;
}

// pnpm store locations to search
const pnpmStoreDirs = [
  path.join(localModules, '.pnpm'),
  path.join(workspaceModules, '.pnpm'),
];

// Packages that Next.js standalone needs at runtime but doesn't bundle.
const needed = [
  'next', 'react', 'react-dom', '@swc/helpers', '@swc/counter', '@next/env',
  'styled-jsx', 'client-only', 'yaml', 'zod',
  // sharp and its full transitive dependency tree
  'sharp', 'semver', 'detect-libc', 'color', 'color-convert', 'color-string',
  'color-name', 'simple-swizzle', 'is-arrayish',
];
for (const pkg of needed) {
  const dest = path.join(nodeModulesPath, pkg);
  // Skip only if already properly present with actual code (not just package.json)
  if (fs.existsSync(dest) && hasCodeContent(dest)) continue;
  // Try local node_modules first, then workspace root, then pnpm store
  const candidates = [path.join(localModules, pkg), path.join(workspaceModules, pkg)];
  let found = false;
  for (const src of candidates) {
    if (!fs.existsSync(src)) continue;
    let realSrc = src;
    try { if (fs.lstatSync(src).isSymbolicLink()) realSrc = fs.realpathSync(src); } catch { continue; }
    if (!hasCodeContent(realSrc)) continue;
    console.log(`  Copying ${pkg} from ${path.dirname(src) === localModules ? 'local' : 'workspace'} node_modules...`);
    try { fs.lstatSync(dest); fs.rmSync(dest, { recursive: true }); } catch {}
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    require('child_process').execSync(`cp -rL "${realSrc}" "${dest}"`);
    found = true;
    break;
  }
  // Fallback: search pnpm versioned store directories
  if (!found) {
    const storeSrc = findInPnpmStore(pkg, pnpmStoreDirs);
    if (storeSrc) {
      console.log(`  Copying ${pkg} from pnpm store...`);
      try { fs.lstatSync(dest); fs.rmSync(dest, { recursive: true }); } catch {}
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      require('child_process').execSync(`cp -rL "${storeSrc}" "${dest}"`);
    }
  }
}
// Step 5b: Copy sharp's @img native bindings from pnpm store
// sharp v0.33+ uses @img/sharp-linux-x64 and @img/sharp-libvips-linux-x64
// which are nested inside the pnpm store under sharp's own node_modules
//
// CRITICAL: Must match the sharp JS wrapper version already copied into standalone.
// The monorepo may hoist a different sharp version (e.g. 0.34.x) at the workspace root.
// Bundling 0.34.x native bindings with a 0.33.x JS wrapper causes "A boolean was expected"
// at runtime because the native API changed between versions.
function findSharpImgDir(pnpmDir, version) {
  if (!fs.existsSync(pnpmDir)) return null;
  // If we know the exact version, match it precisely
  const prefix = version ? `sharp@${version}` : 'sharp@';
  const entries = fs.readdirSync(pnpmDir).filter(e => {
    if (!e.startsWith(prefix)) return false;
    // For exact version match, ensure it's sharp@X.Y.Z (not sharp@X.Y.Z-beta etc.)
    // The pnpm store entry format is sharp@0.33.5 or sharp@0.33.5_optional-dep
    if (version) {
      const rest = e.slice(`sharp@${version}`.length);
      return rest === '' || rest.startsWith('_');
    }
    return true;
  }).sort().reverse();
  for (const entry of entries) {
    const candidate = path.join(pnpmDir, entry, 'node_modules', '@img');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}
// Read the sharp version from the standalone build to match native bindings
const sharpPkgPath = path.join(nodeModulesPath, 'sharp', 'package.json');
let sharpVersion = null;
if (fs.existsSync(sharpPkgPath)) {
  try {
    sharpVersion = JSON.parse(fs.readFileSync(sharpPkgPath, 'utf-8')).version;
    console.log(`  Sharp JS wrapper version in standalone: ${sharpVersion}`);
  } catch {}
}
// Search local pnpm store first (UI's own deps), then workspace root
function findSharpNestedImgDir(modulesDir, version) {
  const sharpDir = path.join(modulesDir, 'sharp');
  const nestedImg = path.join(sharpDir, 'node_modules', '@img');
  if (!fs.existsSync(nestedImg)) return null;
  if (!version) return nestedImg;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(sharpDir, 'package.json'), 'utf-8'));
    return pkg.version === version ? nestedImg : null;
  } catch {
    return null;
  }
}

const imgSrc = findSharpImgDir(path.join(localModules, '.pnpm'), sharpVersion)
  || findSharpImgDir(path.join(workspaceModules, '.pnpm'), sharpVersion)
  || findSharpNestedImgDir(localModules, sharpVersion)
  || findSharpNestedImgDir(workspaceModules, sharpVersion)
  || findSharpImgDir(path.join(localModules, '.pnpm'), null)
  || findSharpImgDir(path.join(workspaceModules, '.pnpm'), null)
  || findSharpNestedImgDir(localModules, null)
  || findSharpNestedImgDir(workspaceModules, null);
if (imgSrc) {
  console.log(`  Using @img bindings from: ${imgSrc}`);
  const imgDest = path.join(nodeModulesPath, '@img');
  fs.mkdirSync(imgDest, { recursive: true });
  let copiedBindings = 0;
  for (const pkg of fs.readdirSync(imgSrc)) {
    const dest = path.join(imgDest, pkg);
    const src = path.join(imgSrc, pkg);
    if (!fs.existsSync(src)) {
      console.log(`  Skipping @img/${pkg}; optional binding is not installed`);
      continue;
    }
    // Always overwrite — earlier steps may have copied mismatched versions
    if (fs.existsSync(dest)) {
      fs.rmSync(dest, { recursive: true, force: true });
    }
    console.log(`  Copying @img/${pkg} (sharp native binding)...`);
    fs.cpSync(src, dest, { recursive: true, dereference: true });
    copiedBindings += 1;
  }
  if (copiedBindings === 0) {
    console.log('WARNING: no installed @img native bindings were copied for sharp');
  } else {
    console.log('Done copying sharp native bindings');
  }
} else {
  console.log('WARNING: @img native bindings for sharp not found in pnpm store');
}
console.log('Done copying workspace dependencies');

// Step 6: Final verification — ensure critical packages are present
const critical = ['styled-jsx', '@swc/helpers', '@next/env'];
for (const pkg of critical) {
  const dest = path.join(nodeModulesPath, pkg);
  if (!fs.existsSync(dest) || !hasCodeContent(dest)) {
    console.log(`WARNING: ${pkg} still missing after postbuild — UI may fail at runtime`);
  }
}

console.log('\nPostbuild complete!');
