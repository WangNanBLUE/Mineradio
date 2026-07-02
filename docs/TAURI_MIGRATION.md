# Mineradio Tauri Migration

## Branch Scope

`v1.3.0` starts the Tauri shell migration from `v1.2.0`.

This first slice keeps the current Mineradio web UI and Node API server intact. Tauri is introduced as a desktop shell that loads the existing local server at `http://127.0.0.1:3000`.

## Current State

- Tauri is now the default development and macOS packaging path: `npm start`, `npm run build`, and `npm run build:mac` route to Tauri commands.
- Electron publishing and runtime entrypoints have been removed. The old `desktop/` Electron source and Electron-only installer resources are no longer part of the active tree.
- Tauri v2 npm packages are installed.
- `src-tauri/` contains the initial Rust shell configuration.
- `npm run tauri:dev` is wired to Tauri CLI.
- `scripts/tauri-dev-server.js` starts or reuses `node server.js` before Tauri opens the window.
- The Rust toolchain is installed locally and the debug macOS `.app` build has been verified.
- The Tauri compatibility bridge exposes the current `window.desktopWindow` subset used by the web UI.
- Tauri build now prepares a trimmed runtime resource set before bundling, copying only the Node packages required by `server.js` / `dj-analyzer.js` instead of the full development `node_modules`.
- Tauri packages now include a transitional Node runtime at `Contents/Resources/node/bin/node`; the Rust shell prefers this bundled runtime before falling back to system Node. macOS packages pin this runtime to Node v20.20.2 so the bundled Node binary stays compatible with macOS 11+ on Apple Silicon instead of inheriting the build machine's Node minimum system version.
- The macOS release packaging script rebuilds the final DMG from a copied `.app` after full ad-hoc bundle signing, so sealed resources verify on another Mac even before Developer ID signing/notarization is added.
- The Tauri shell now passes the same app-data cookie, QQ cookie, update, and beatmap cache paths into `server.js` that Electron used, keeping downloaded update assets under the app data `updates` directory.
- Opening a downloaded update installer now has a native Tauri command with the same safety boundary as Electron: only existing files inside the app data `updates` directory can be opened.
- JSON archive import/export now uses native Tauri file dialogs.
- Global hotkey registration now uses `tauri-plugin-global-shortcut` and emits the existing renderer hotkey actions.
- Desktop lyrics now have a Tauri transparent always-on-top overlay window, with state updates, close, lock, pointer capture, mouse pass-through, and drag movement wired through the existing overlay page.
- Wallpaper mode now has a Tauri basic overlay window that loads the existing `wallpaper.html`, receives renderer state updates, ignores cursor events, and tracks the primary display bounds.
- Tauri capabilities now include the dynamic overlay windows (`desktop-lyrics`, `wallpaper`) so their overlay bridge can listen for events and invoke native commands.
- macOS menu bar lyrics now use Tauri tray title items for lyric text plus previous/play-next controls, routed back to existing renderer actions.
- NetEase and QQ Music official login now open in internal Tauri webview windows, poll native WebKit cookies, return cookie headers to the existing renderer login flow, and support clearing each provider's login data directory.
- macOS native fullscreen now uses Tauri `setFullscreen(true)` through the compatibility bridge, tracks native/html/windowed fullscreen state, handles Escape exit, restores a windowed size after leaving fullscreen, and reports current/primary display metadata for multi-monitor decisions.
- Single-instance behavior is now restored in Tauri: launching a second app instance focuses and restores the existing main window instead of opening another shell.
- `npm run tauri:build:mac` now builds a Tauri DMG and copies release assets into `dist/`, including `latest-mac.yml` for the existing update fallback parser and a mac SHA256SUMS file.

## Toolchain Requirement

If this workspace moves to a fresh Mac, install prerequisites before building:

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
xcode-select --install
```

After installation, verify:

```bash
rustc --version
cargo --version
npm run tauri:dev
```

Current local verification command:

```bash
. "$HOME/.cargo/env" && npx tauri build --debug --bundles app
```

Current local release packaging command:

```bash
npm run tauri:build:mac
```

Default package scripts now point at the Tauri path:

```bash
npm start
npm run build
npm run build:mac
```

Legacy Electron packaging commands and the local Electron comparison launcher have been removed.

The current debug macOS `.app` is about 189 MB after bundling the transitional Node runtime. The bundled runtime `node_modules` is about 30 MB and excludes Electron, electron-builder, and Tauri CLI packages. Without the bundled Node runtime, the trimmed app was about 62 MB.

## Migration Plan

1. Bring up the Tauri shell with the existing local Node server.
2. Replace Electron window controls with Tauri window APIs. Done for minimize, maximize, fullscreen, close, and state reads.
3. Rebuild native JSON import/export with Tauri file dialogs. Done.
4. Rebuild global hotkey registration through Tauri and route native events back to the renderer. Done for normal accelerator bindings.
5. Rebuild desktop lyrics as a transparent Tauri window. Done as a macOS-first MVP using the existing `desktop-lyrics.html` renderer.
6. Rebuild macOS menu bar lyrics and controls with native Tauri tray/menu APIs. Done as a tray-title MVP with text, previous, play/pause, and next items.
7. Rebuild official music login windows with isolated provider sessions and native cookie polling. Done for NetEase and QQ Music as a Tauri webview MVP.
8. Trim packaged Node runtime dependencies so Tauri does not bundle Electron development packages. Done through `scripts/prepare-tauri-resources.js`.
9. Bundle a transitional Node runtime so packaged Tauri builds can launch `server.js` without requiring the user to install Node. Done for macOS debug app builds.
10. Rebuild macOS native fullscreen behavior in Tauri and verify custom controls in WebKit. Done in the Tauri bridge with native fullscreen, state sync, Escape exit, windowed restore, and display metadata.
11. Rebuild wallpaper mode in Tauri. Done as a basic low-level overlay window using the existing wallpaper renderer and state bridge; exact Windows WorkerW desktop parenting remains pending.
12. Restore desktop lifecycle parity. Done for single-instance launch/focus behavior.
13. Move update flow from Electron-specific packaging to Tauri-compatible packaging. Partially done: app-data update paths, native installer opening, and `latest-mac.yml` generation are wired; signing/notarization and GitHub Release publishing are still pending.
14. Decide whether to keep `server.js` as a long-term sidecar or migrate API endpoints into Rust.
15. Make Tauri the default package script path and remove Electron. Done: Electron publishing scripts, electron-builder configuration, Electron runtime dependency, `desktop/`, and Electron-only installer resources have been removed.

## Known Gaps

- Packaged Tauri builds now include a transitional Node runtime and no longer require system Node for the verified macOS debug app path. This still needs production signing/notarization validation and cross-architecture packaging decisions.
- Runtime dependency trimming is in place, but the long-term `server.js` strategy is not finished: either keep a formal sidecar with managed Node runtime, or migrate API endpoints into Rust.
- Login windows now use separate Tauri data directories and native cookie polling, but still need real-account verification for provider page changes and QQ playback-key warmup edge cases.
- Update installer opening parity and `latest-mac.yml` generation are rebuilt, but the complete Tauri release/update pipeline still needs signing/notarization validation and GitHub Release asset decisions.
- Global hotkeys need broader real-device coverage for system-reserved combinations and media keys, but the app-level Tauri registration path is in place.
- Tauri desktop lyrics now apply the same locked/pass-through and pointer-capture rules as Electron for normal mouse handling, but still need exact Windows middle-button lock toggling parity.
- Tauri wallpaper mode is only a basic always-on-bottom/primary-display overlay. It is not yet exact Windows WorkerW parity and does not yet implement multi-display wallpaper placement.
- Tauri menu bar lyrics use separate tray items for text and controls. On macOS the lyric text can be rendered as a gradient tray image; non-macOS keeps the plain tray title fallback.
- Tauri fullscreen bridge is implemented with display metadata, but should still be manually checked across multiple displays and with macOS Spaces animation settings before release.
- Electron publishing and runtime source have been removed. Tauri Windows packaging and update path still need Windows-side validation before public Windows release.
