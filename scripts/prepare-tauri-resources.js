const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const sourceNodeModules = path.join(root, 'node_modules');
const outRoot = path.join(root, 'src-tauri', 'resources');
const outNodeModules = path.join(outRoot, 'node_modules');
const outNodeBin = path.join(outRoot, 'node', 'bin');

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

function findCurrentNodeBinary() {
  const candidate = process.execPath;
  if (candidate && fs.existsSync(candidate)) return candidate;
  throw new Error('无法定位当前 Node 可执行文件');
}

function copyNodeRuntime() {
  const source = findCurrentNodeBinary();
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
