#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');

if (process.platform !== 'win32') {
  console.error('[TauriBuild] Windows NSIS installer must be built on Windows or a Windows CI runner.');
  console.error(`[TauriBuild] Current host is ${process.platform}; no .exe installer will be produced here.`);
  process.exit(1);
}

const result = spawnSync('tauri', ['build', '--bundles', 'nsis'], {
  stdio: 'inherit',
  shell: true,
});

process.exit(result.status || 0);
