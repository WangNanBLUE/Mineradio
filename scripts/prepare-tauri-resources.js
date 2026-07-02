const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const sourceNodeModules = path.join(root, 'node_modules');
const outRoot = path.join(root, 'src-tauri', 'resources');
const outNodeModules = path.join(outRoot, 'node_modules');
const outNodeBin = path.join(outRoot, 'node', 'bin');
const runtimeCacheRoot = path.join(root, '.tauri-runtime-cache');
const nodeRuntimeVersion = process.env.MINERADIO_TAURI_NODE_VERSION || 'v20.20.2';

const runtimeRoots = [
  'NeteaseCloudMusicApi',
  'mpg123-decoder'
];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function copyDir(src, dest) {
  fs.cpSync(src, dest, {
    recursive: true,
    force: true,
    dereference: true,
    filter(source) {
      const name = path.basename(source);
      if (name === '.git' || name === '.github' || name === 'test' || name === 'tests') return false;
      if (name === 'docs' || name === 'coverage' || name === '.cache') return false;
      if (name.endsWith('.map')) return false;
      return true;
    }
  });
}

function nodeRuntimePlatform() {
  if (process.platform !== 'darwin') return process.platform;
  return 'darwin';
}

function nodeRuntimeArch() {
  if (process.env.MINERADIO_TAURI_NODE_ARCH) return process.env.MINERADIO_TAURI_NODE_ARCH;
  if (process.env.TAURI_ARCH) return process.env.TAURI_ARCH === 'aarch64' ? 'arm64' : process.env.TAURI_ARCH;
  if (process.env.CARGO_BUILD_TARGET && /aarch64|arm64/.test(process.env.CARGO_BUILD_TARGET)) return 'arm64';
  if (process.env.CARGO_BUILD_TARGET && /x86_64|x64/.test(process.env.CARGO_BUILD_TARGET)) return 'x64';
  return process.arch === 'arm64' ? 'arm64' : 'x64';
}

function downloadFileSync(url, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  try {
    execFileSync('curl', ['-L', '--fail', '--silent', '--show-error', '-o', tmp, url], { stdio: 'inherit' });
    fs.renameSync(tmp, dest);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function ensureBundledNodeRuntime() {
  if (process.env.MINERADIO_TAURI_NODE_BINARY) {
    const custom = path.resolve(process.env.MINERADIO_TAURI_NODE_BINARY);
    if (!fs.existsSync(custom)) throw new Error(`MINERADIO_TAURI_NODE_BINARY 不存在: ${custom}`);
    return custom;
  }
  const platform = nodeRuntimePlatform();
  const arch = nodeRuntimeArch();
  if (platform !== 'darwin') {
    const current = process.execPath;
    if (current && fs.existsSync(current)) return current;
    throw new Error('无法定位当前 Node 可执行文件');
  }
  const archiveName = `node-${nodeRuntimeVersion}-darwin-${arch}.tar.xz`;
  const archivePath = path.join(runtimeCacheRoot, archiveName);
  const extractDir = path.join(runtimeCacheRoot, `node-${nodeRuntimeVersion}-darwin-${arch}`);
  const nodeBinary = path.join(extractDir, 'bin', 'node');
  if (fs.existsSync(nodeBinary)) return nodeBinary;
  if (!fs.existsSync(archivePath)) {
    const url = `https://nodejs.org/download/release/latest-v20.x/${archiveName}`;
    console.log(`[TauriResources] downloading compatible Node runtime: ${url}`);
    downloadFileSync(url, archivePath);
  }
  fs.rmSync(extractDir, { recursive: true, force: true });
  execFileSync('tar', ['-xf', archivePath, '-C', runtimeCacheRoot], { stdio: 'inherit' });
  if (!fs.existsSync(nodeBinary)) throw new Error(`Node runtime 解压失败: ${nodeBinary}`);
  return nodeBinary;
}

function copyNodeRuntime() {
  const source = ensureBundledNodeRuntime();
  const dest = path.join(outNodeBin, process.platform === 'win32' ? 'node.exe' : 'node');
  fs.mkdirSync(outNodeBin, { recursive: true });
  fs.copyFileSync(source, dest);
  if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);
  return dest;
}

function packageDir(name) {
  return path.join(sourceNodeModules, ...name.split('/'));
}

function outPackageDir(name) {
  return path.join(outNodeModules, ...name.split('/'));
}

function resolveDependency(parent, name) {
  const parts = parent ? parent.split('/') : [];
  while (parts.length) {
    const candidate = path.join(sourceNodeModules, ...parts, 'node_modules', ...name.split('/'));
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    parts.pop();
    if (name.startsWith('@') && parts.length % 2 === 1) parts.pop();
  }
  const rootCandidate = packageDir(name);
  if (fs.existsSync(path.join(rootCandidate, 'package.json'))) return rootCandidate;
  return null;
}

function collectPackage(name, seen, queue, parent) {
  if (seen.has(name)) return;
  const dir = resolveDependency(parent, name);
  if (!dir) {
    console.warn(`[TauriResources] missing runtime dependency: ${name}`);
    return;
  }
  seen.set(name, dir);
  const pkg = readJson(path.join(dir, 'package.json'));
  const deps = Object.assign({}, pkg.dependencies || {}, pkg.optionalDependencies || {});
  for (const dep of Object.keys(deps)) queue.push({ name: dep, parent: name });
}

function main() {
  if (!fs.existsSync(sourceNodeModules)) {
    throw new Error('node_modules 不存在，请先执行 npm install');
  }
  fs.rmSync(outRoot, { recursive: true, force: true });
  fs.mkdirSync(outNodeModules, { recursive: true });

  const seen = new Map();
  const queue = runtimeRoots.map((name) => ({ name, parent: null }));
  while (queue.length) {
    const item = queue.shift();
    collectPackage(item.name, seen, queue, item.parent);
  }

  for (const [name, dir] of seen) {
    copyDir(dir, outPackageDir(name));
  }

  const nodeDest = copyNodeRuntime();
  fs.copyFileSync(path.join(root, 'package.json'), path.join(outRoot, 'package.json'));
  console.log(`[TauriResources] copied ${seen.size} runtime packages to ${path.relative(root, outNodeModules)}`);
  console.log(`[TauriResources] copied Node runtime to ${path.relative(root, nodeDest)}`);
}

main();
