#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const mode = process.argv.includes('--debug') ? 'debug' : 'release';
const version = String(pkg.version || '').trim();
const arch = process.env.MINERADIO_TAURI_MAC_ARCH || (process.arch === 'arm64' ? 'arm64' : 'x64');
const targetTriple = process.env.MINERADIO_TAURI_TARGET_TRIPLE || '';
const bundleRoot = targetTriple
  ? path.join(root, 'src-tauri', 'target', targetTriple, mode, 'bundle')
  : path.join(root, 'src-tauri', 'target', mode, 'bundle');
const dmgDir = path.join(bundleRoot, 'dmg');
const outDir = path.join(root, 'dist');

function fail(message) {
  console.error(`[TauriRelease] ${message}`);
  process.exit(1);
}

function sha512Base64(filePath) {
  return crypto.createHash('sha512').update(fs.readFileSync(filePath)).digest('base64');
}

function sha256Hex(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function newestFile(files) {
  return files
    .map(file => ({ file, mtime: fs.statSync(file).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)[0]
    ?.file;
}

function run(command, args, opts) {
  execFileSync(command, args, Object.assign({ stdio: 'inherit' }, opts || {}));
}

function attachDmg(dmgPath) {
  const output = execFileSync('hdiutil', ['attach', '-nobrowse', '-readonly', dmgPath], { encoding: 'utf8' });
  const mount = output
    .split(/\r?\n/)
    .map(line => line.match(/\/Volumes\/.+$/))
    .filter(Boolean)
    .map(match => match[0])
    .pop();
  if (!mount) fail(`Unable to mount source DMG: ${dmgPath}`);
  return mount;
}

function detachDmg(mountPath) {
  if (!mountPath) return;
  try {
    execFileSync('hdiutil', ['detach', mountPath, '-quiet'], { stdio: 'ignore' });
  } catch (error) {
    try {
      execFileSync('hdiutil', ['detach', mountPath, '-force', '-quiet'], { stdio: 'ignore' });
    } catch (_) {}
  }
}

function codesignApp(appPath) {
  run('xattr', ['-cr', appPath]);
  run('codesign', ['--force', '--deep', '--sign', '-', appPath]);
  run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath]);
}

function createSignedDmg(sourceDmg, dmgOut) {
  if (process.platform !== 'darwin') {
    fs.copyFileSync(sourceDmg, dmgOut);
    return;
  }
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mineradio-tauri-dmg-'));
  const dmgRoot = path.join(tempRoot, 'Mineradio');
  let mountPath = '';
  try {
    mountPath = attachDmg(sourceDmg);
    const mountedApp = path.join(mountPath, 'Mineradio.app');
    if (!fs.existsSync(mountedApp)) fail(`Mineradio.app not found in mounted DMG: ${mountPath}`);
    fs.mkdirSync(dmgRoot, { recursive: true });
    const signedApp = path.join(dmgRoot, 'Mineradio.app');
    fs.cpSync(mountedApp, signedApp, { recursive: true, dereference: false });
    codesignApp(signedApp);
    try {
      fs.symlinkSync('/Applications', path.join(dmgRoot, 'Applications'));
    } catch (_) {}
    fs.rmSync(dmgOut, { force: true });
    run('hdiutil', [
      'create',
      '-volname', 'Mineradio',
      '-srcfolder', dmgRoot,
      '-format', 'UDZO',
      '-ov',
      dmgOut
    ]);
  } finally {
    detachDmg(mountPath);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (!version) fail('package.json version is empty');
if (!fs.existsSync(dmgDir)) {
  fail(`DMG output directory not found: ${path.relative(root, dmgDir)}`);
}

const sourceDmg = newestFile(
  fs.readdirSync(dmgDir)
    .filter(name => /\.dmg$/i.test(name))
    .map(name => path.join(dmgDir, name))
);
if (!sourceDmg) fail(`No DMG found in ${path.relative(root, dmgDir)}`);

fs.mkdirSync(outDir, { recursive: true });

const dmgName = `Mineradio-${version}-${arch}.dmg`;
const dmgOut = path.join(outDir, dmgName);
createSignedDmg(sourceDmg, dmgOut);

const size = fs.statSync(dmgOut).size;
const sha512 = sha512Base64(dmgOut);
const sha256 = sha256Hex(dmgOut);
const releaseDate = new Date().toISOString();

const latestMacYml = [
  `version: ${version}`,
  `path: ${dmgName}`,
  `sha512: ${sha512}`,
  `size: ${size}`,
  `releaseDate: '${releaseDate}'`,
  'files:',
  `  - url: ${dmgName}`,
  `    sha512: ${sha512}`,
  `    size: ${size}`,
  '',
].join('\n');
const latestMacName = `latest-mac-${arch}.yml`;
fs.writeFileSync(path.join(outDir, latestMacName), latestMacYml);
fs.writeFileSync(path.join(outDir, 'latest-mac.yml'), latestMacYml);

const sums = [
  `${sha256}  ${dmgName}`,
  `${sha256Hex(path.join(outDir, latestMacName))}  ${latestMacName}`,
  '',
].join('\n');
const sumsName = `Mineradio-${version}-mac-${arch}-SHA256SUMS.txt`;
fs.writeFileSync(path.join(outDir, sumsName), sums);

console.log(`[TauriRelease] copied ${path.relative(root, sourceDmg)} -> ${path.relative(root, dmgOut)}`);
console.log(`[TauriRelease] wrote ${path.relative(root, path.join(outDir, latestMacName))}`);
console.log(`[TauriRelease] wrote ${path.relative(root, path.join(outDir, sumsName))}`);
