#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const mode = process.argv.includes('--debug') ? 'debug' : 'release';
const version = String(pkg.version || '').trim();
const arch = process.env.MINERADIO_TAURI_MAC_ARCH || (process.arch === 'arm64' ? 'arm64' : 'x64');
const bundleRoot = path.join(root, 'src-tauri', 'target', mode, 'bundle');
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
fs.copyFileSync(sourceDmg, dmgOut);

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
fs.writeFileSync(path.join(outDir, 'latest-mac.yml'), latestMacYml);

const sums = [
  `${sha256}  ${dmgName}`,
  `${sha256Hex(path.join(outDir, 'latest-mac.yml'))}  latest-mac.yml`,
  '',
].join('\n');
fs.writeFileSync(path.join(outDir, `Mineradio-${version}-mac-SHA256SUMS.txt`), sums);

console.log(`[TauriRelease] copied ${path.relative(root, sourceDmg)} -> ${path.relative(root, dmgOut)}`);
console.log(`[TauriRelease] wrote ${path.relative(root, path.join(outDir, 'latest-mac.yml'))}`);
console.log(`[TauriRelease] wrote ${path.relative(root, path.join(outDir, `Mineradio-${version}-mac-SHA256SUMS.txt`))}`);
