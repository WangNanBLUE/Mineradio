const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3000);
const ROOT = path.resolve(__dirname, '..');

function probeServer() {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port: PORT, path: '/api/app/version', timeout: 1200 }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 500);
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

async function main() {
  if (await probeServer()) {
    console.log(`[TauriDev] Reusing Mineradio server at http://${HOST}:${PORT}`);
    return;
  }

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    detached: true,
    env: { ...process.env, HOST, PORT: String(PORT) },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  child.unref();
  console.log(`[TauriDev] Started Mineradio server pid=${child.pid} at http://${HOST}:${PORT}`);
}

main().catch((err) => {
  console.error('[TauriDev] Failed to start server:', err);
  process.exit(1);
});
