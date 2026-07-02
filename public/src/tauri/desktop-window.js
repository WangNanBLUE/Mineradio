(function(){
  if (window.desktopWindow || !window.__TAURI__) return;

  var win = window.__TAURI__.window && window.__TAURI__.window.getCurrentWindow
    ? window.__TAURI__.window.getCurrentWindow()
    : null;
  var tauriWindowApi = window.__TAURI__.window || {};
  var tauriDpiApi = window.__TAURI__.dpi || {};
  var invoke = window.__TAURI__.core && window.__TAURI__.core.invoke ? window.__TAURI__.core.invoke : null;
  var eventApi = window.__TAURI__.event || null;
  var listeners = {
    state: [],
    globalHotkey: [],
    desktopLyricsEnabled: [],
    desktopLyricsLock: [],
    menuBarLyricsEnabled: []
  };
  var fullscreenState = {
    native: false,
    requested: false,
    restoreBounds: null,
    lastEmitAt: 0,
    emitTimers: []
  };

  function ok(extra) {
    return Object.assign({ ok: true }, extra || {});
  }

  function noOp(extra) {
    return Promise.resolve(ok(extra));
  }

  function invokeOk(command, payload) {
    if (!invoke) return Promise.resolve({ ok: false, error: 'TAURI_INVOKE_UNAVAILABLE' });
    return invoke(command, payload || {});
  }

  function isMacPlatform() {
    var platform = navigator && (navigator.userAgentData && navigator.userAgentData.platform || navigator.platform || navigator.userAgent || '');
    return /mac/i.test(String(platform));
  }

  function compactMenuBarText(payload) {
    payload = payload || {};
    var text = String(payload.text || '').replace(/\s+/g, ' ').trim();
    var title = String(payload.title || '').replace(/\s+/g, ' ').trim();
    var artist = String(payload.artist || '').replace(/\s+/g, ' ').trim();
    var raw = text || (artist && title ? title + ' - ' + artist : title);
    return Array.from(raw).slice(0, 96).join('');
  }

  function cssColor(value, fallback) {
    var raw = String(value || '').trim();
    return raw || fallback;
  }

  function withMacMenuBarGradientIcon(payload) {
    payload = Object.assign({}, payload || {});
    if (!payload.enabled || !isMacPlatform()) return payload;
    try {
      var text = compactMenuBarText(payload);
      if (!text) return payload;
      var colors = payload.colors || {};
      var progress = Number(payload.progress);
      if (!isFinite(progress)) progress = 0;
      progress = Math.max(0, Math.min(1, progress));
      var canvas = document.createElement('canvas');
      var context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) return payload;
      var font = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif';
      var fontSize = 32;
      var padX = 12;
      var height = 38;
      context.font = '800 ' + fontSize + 'px ' + font;
      var textWidth = context.measureText(text).width;
      var width = Math.max(56, Math.min(430, Math.ceil(textWidth + padX * 2)));
      canvas.width = width;
      canvas.height = height;
      context.clearRect(0, 0, width, height);
      context.font = '800 ' + fontSize + 'px ' + font;
      context.textAlign = 'left';
      context.textBaseline = 'middle';
      var innerWidth = Math.max(1, width - padX * 2);
      var progressX = textWidth * progress;
      var maxScroll = Math.max(0, textWidth - innerWidth);
      var scrollX = Math.max(0, Math.min(maxScroll, progressX - innerWidth * 0.5));
      var textLeft = textWidth <= innerWidth ? (width - textWidth) / 2 : padX - scrollX;
      var highlightWidth = Math.max(0, Math.min(textWidth, textWidth * progress));
      context.shadowColor = 'rgba(0,0,0,0.42)';
      context.shadowBlur = 2;
      context.fillStyle = 'rgba(222,230,238,0.72)';
      context.fillText(text, textLeft, height / 2 + 1);
      if (highlightWidth > 0.5) {
        context.save();
        context.beginPath();
        context.rect(Math.floor(textLeft), 0, Math.ceil(highlightWidth + 1), height);
        context.clip();
        context.shadowColor = 'rgba(35,255,151,0.36)';
        context.shadowBlur = 2;
        context.fillStyle = cssColor(colors.karaoke || colors.secondary, '#20e37a');
        context.fillText(text, textLeft, height / 2 + 1);
        context.restore();
      }
      var image = context.getImageData(0, 0, width, height);
      payload.gradientIcon = {
        width: width,
        height: height,
        rgba: Array.from(image.data)
      };
    } catch (error) {
      console.warn('[MenuBarLyrics] gradient icon render failed:', error);
    }
    return payload;
  }

  function physicalSize(width, height) {
    if (typeof tauriWindowApi.PhysicalSize === 'function') return new tauriWindowApi.PhysicalSize(width, height);
    if (typeof tauriDpiApi.PhysicalSize === 'function') return new tauriDpiApi.PhysicalSize(width, height);
    return { Physical: { width: Math.round(width), height: Math.round(height) } };
  }

  function physicalPosition(x, y) {
    if (typeof tauriWindowApi.PhysicalPosition === 'function') return new tauriWindowApi.PhysicalPosition(x, y);
    if (typeof tauriDpiApi.PhysicalPosition === 'function') return new tauriDpiApi.PhysicalPosition(x, y);
    return { Physical: { x: Math.round(x), y: Math.round(y) } };
  }

  function readDimension(value, fallback) {
    var n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }

  function monitorId(monitor) {
    if (!monitor) return '';
    if (monitor.id != null) return String(monitor.id);
    if (monitor.name != null) return String(monitor.name);
    var pos = monitor.position || {};
    var size = monitor.size || {};
    return [pos.x || 0, pos.y || 0, size.width || 0, size.height || 0].join(':');
  }

  function monitorBounds(monitor) {
    if (!monitor || !monitor.position || !monitor.size) return null;
    return {
      x: Math.round(Number(monitor.position.x) || 0),
      y: Math.round(Number(monitor.position.y) || 0),
      width: Math.round(Number(monitor.size.width) || 0),
      height: Math.round(Number(monitor.size.height) || 0)
    };
  }

  function rectsOverlapOnY(a, b) {
    if (!a || !b) return false;
    var aTop = Number(a.y) || 0;
    var bTop = Number(b.y) || 0;
    var aBottom = aTop + (Number(a.height) || 0);
    var bBottom = bTop + (Number(b.height) || 0);
    return aBottom > bTop && bBottom > aTop;
  }

  async function getDisplayState() {
    var defaults = {
      displayId: null,
      primaryDisplayId: null,
      isPrimaryDisplay: true,
      hasDisplayOnLeft: false,
      hasDisplayOnRight: false,
      displayBounds: null
    };
    if (!tauriWindowApi.availableMonitors || !tauriWindowApi.primaryMonitor) return defaults;
    try {
      var monitors = await tauriWindowApi.availableMonitors();
      var primary = await tauriWindowApi.primaryMonitor();
      var current = null;
      if (tauriWindowApi.currentMonitor) {
        try { current = await tauriWindowApi.currentMonitor(); } catch (e) {}
      }
      if (!current && win && tauriWindowApi.monitorFromPoint) {
        try {
          var position = await win.outerPosition();
          var size = await win.outerSize();
          current = await tauriWindowApi.monitorFromPoint(
            Math.round((Number(position.x) || 0) + (Number(size.width) || 0) / 2),
            Math.round((Number(position.y) || 0) + (Number(size.height) || 0) / 2)
          );
        } catch (e) {}
      }
      current = current || primary || (monitors && monitors[0]) || null;
      var bounds = monitorBounds(current) || monitorBounds(primary);
      var displayId = monitorId(current);
      var primaryId = monitorId(primary);
      var edgeTolerance = 2;
      var hasDisplayOnLeft = (monitors || []).some(function(candidate){
        var candidateId = monitorId(candidate);
        var candidateBounds = monitorBounds(candidate);
        if (!candidate || candidateId === displayId || !candidateBounds) return false;
        return rectsOverlapOnY(bounds, candidateBounds)
          && Math.abs((candidateBounds.x + candidateBounds.width) - bounds.x) <= edgeTolerance;
      });
      var hasDisplayOnRight = (monitors || []).some(function(candidate){
        var candidateId = monitorId(candidate);
        var candidateBounds = monitorBounds(candidate);
        if (!candidate || candidateId === displayId || !candidateBounds) return false;
        return rectsOverlapOnY(bounds, candidateBounds)
          && Math.abs((bounds.x + bounds.width) - candidateBounds.x) <= edgeTolerance;
      });
      return {
        displayId: displayId || null,
        primaryDisplayId: primaryId || null,
        isPrimaryDisplay: !!(displayId && primaryId && displayId === primaryId),
        hasDisplayOnLeft: hasDisplayOnLeft,
        hasDisplayOnRight: hasDisplayOnRight,
        displayBounds: bounds
      };
    } catch (e) {
      return defaults;
    }
  }

  async function captureWindowedBounds() {
    if (!win) return null;
    var fullscreen = false;
    var maximized = false;
    try { fullscreen = !!(await win.isFullscreen()); } catch (e) {}
    try { maximized = !!(await win.isMaximized()); } catch (e) {}
    if (fullscreen || maximized) return fullscreenState.restoreBounds;
    try {
      var position = await win.outerPosition();
      var size = await win.outerSize();
      return {
        x: Math.round(position.x),
        y: Math.round(position.y),
        width: Math.max(960, Math.round(size.width)),
        height: Math.max(540, Math.round(size.height))
      };
    } catch (e) {
      return fullscreenState.restoreBounds;
    }
  }

  async function restoreWindowedBounds() {
    if (!win) return;
    var bounds = fullscreenState.restoreBounds;
    if (!bounds) {
      var width = Math.max(960, Math.round(window.screen.availWidth * 0.78));
      var height = Math.max(540, Math.round(width / 1.777));
      height = Math.min(height, Math.max(540, Math.round(window.screen.availHeight * 0.82)));
      width = Math.round(height * 1.777);
      bounds = {
        x: Math.max(0, Math.round((window.screen.availWidth - width) / 2)),
        y: Math.max(0, Math.round((window.screen.availHeight - height) / 2)),
        width: width,
        height: height
      };
    }
    try { if (await win.isMaximized()) await win.unmaximize(); } catch (e) {}
    try { await win.setMinSize(physicalSize(960, 540)); } catch (e) {}
    try { await win.setSize(physicalSize(readDimension(bounds.width, 1280), readDimension(bounds.height, 720))); } catch (e) {}
    try { await win.setPosition(physicalPosition(Number(bounds.x) || 80, Number(bounds.y) || 80)); } catch (e) {}
  }

  async function getState() {
    if (!win) return {};
    var isFullScreen = false;
    var isMaximized = false;
    try { isFullScreen = !!(await win.isFullscreen()); } catch (e) {}
    try { isMaximized = !!(await win.isMaximized()); } catch (e) {}
    var displayState = await getDisplayState();
    return {
      isDesktop: true,
      isTauri: true,
      isMaximized: isMaximized,
      isFullScreen: isFullScreen,
      isNativeFullScreen: isFullScreen,
      isHtmlFullScreen: !!document.fullscreenElement,
      isWindowFullScreen: !!fullscreenState.requested,
      isMinimized: false,
      isVisible: !document.hidden,
      isFocused: document.hasFocus(),
      displayId: displayState.displayId,
      primaryDisplayId: displayState.primaryDisplayId,
      isPrimaryDisplay: displayState.isPrimaryDisplay,
      hasDisplayOnLeft: displayState.hasDisplayOnLeft,
      hasDisplayOnRight: displayState.hasDisplayOnRight,
      displayBounds: displayState.displayBounds
    };
  }

  function emitState() {
    fullscreenState.lastEmitAt = Date.now();
    getState().then(function(state){
      fullscreenState.native = !!(state && state.isNativeFullScreen);
      listeners.state.slice().forEach(function(callback){
        try { callback(state); } catch (e) {}
      });
    });
  }

  function scheduleStateEmit(delay) {
    var timer = setTimeout(function(){
      fullscreenState.emitTimers = fullscreenState.emitTimers.filter(function(item){ return item !== timer; });
      emitState();
    }, delay || 40);
    fullscreenState.emitTimers.push(timer);
  }

  function onStateChange(callback) {
    if (typeof callback !== 'function') return function(){};
    listeners.state.push(callback);
    getState().then(callback).catch(function(){ callback({ isDesktop: true, isTauri: true }); });
    return function(){
      listeners.state = listeners.state.filter(function(item){ return item !== callback; });
    };
  }

  if (win && typeof win.listen === 'function') {
    [
      'tauri://resize',
      'tauri://move',
      'tauri://focus',
      'tauri://blur',
      'tauri://scale-change',
      'tauri://theme-changed',
      'tauri://window-event'
    ].forEach(function(eventName){
      win.listen(eventName, emitState).catch(function(){});
    });
  }
  document.addEventListener('fullscreenchange', emitState);
  window.addEventListener('focus', emitState);
  window.addEventListener('blur', emitState);
  document.addEventListener('visibilitychange', emitState);
  document.addEventListener('keydown', function(event){
    if (event.key !== 'Escape') return;
    if (!fullscreenState.requested && !fullscreenState.native) return;
    if (win) {
      win.isFullscreen().then(function(active){
        if (active) return exitNativeFullscreen();
      }).catch(function(){});
    }
  }, true);

  if (eventApi && typeof eventApi.listen === 'function') {
    eventApi.listen('mineradio-global-hotkey-native', function(event){
      var payload = event && event.payload || {};
      listeners.globalHotkey.slice().forEach(function(callback){
        try { callback(payload); } catch (e) {}
      });
    }).catch(function(){});
    eventApi.listen('mineradio-desktop-lyrics-enabled-state', function(event){
      var payload = event && event.payload || {};
      listeners.desktopLyricsEnabled.slice().forEach(function(callback){
        try { callback(payload); } catch (e) {}
      });
    }).catch(function(){});
    eventApi.listen('mineradio-desktop-lyrics-lock-state', function(event){
      var payload = event && event.payload || {};
      listeners.desktopLyricsLock.slice().forEach(function(callback){
        try { callback(payload); } catch (e) {}
      });
    }).catch(function(){});
    eventApi.listen('mineradio-menu-bar-lyrics-enabled-state', function(event){
      var payload = event && event.payload || {};
      listeners.menuBarLyricsEnabled.slice().forEach(function(callback){
        try { callback(payload); } catch (e) {}
      });
    }).catch(function(){});
  }

  function addListener(bucket, callback) {
    if (typeof callback !== 'function') return function(){};
    listeners[bucket].push(callback);
    return function(){
      listeners[bucket] = listeners[bucket].filter(function(item){ return item !== callback; });
    };
  }

  async function openExternalUrl(url) {
    if (!url) return ok();
    if (invoke) {
      await invoke('open_external', { target: url });
      return ok();
    }
    window.open(url, '_blank');
    return ok();
  }

  function waitForLoginResult(provider, initialResult) {
    if (initialResult && initialResult.ok) return Promise.resolve(initialResult);
    if (initialResult && (initialResult.error || initialResult.cancelled)) {
      console.warn('[TauriLogin] initial result failed', provider, initialResult);
      return Promise.resolve(initialResult);
    }
    if (!invoke || !eventApi || typeof eventApi.once !== 'function') {
      console.warn('[TauriLogin] unavailable', provider, initialResult);
      return Promise.resolve(initialResult || { ok: false, error: 'TAURI_LOGIN_UNAVAILABLE' });
    }
    var label = provider === 'qq' ? 'qq-login' : 'netease-login';
    var eventName = 'mineradio-login-result-' + label;
    var settled = false;
    var pollTimer = null;
    var timeoutTimer = null;
    var unlistenPromise = null;

    function finish(resolve, result) {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (unlistenPromise && typeof unlistenPromise.then === 'function') {
        unlistenPromise.then(function(unlisten){
          try { if (typeof unlisten === 'function') unlisten(); } catch (e) {}
        }).catch(function(){});
      }
      result = result || { ok: false, cancelled: true, message: '登录窗口已关闭' };
      if (!result.ok) console.warn('[TauriLogin] finished without login', provider, result);
      resolve(result);
    }

    return new Promise(function(resolve){
      unlistenPromise = eventApi.once(eventName, function(event){
        finish(resolve, event && event.payload);
      });
      pollTimer = setInterval(function(){
        invoke('poll_music_login', { provider: provider }).then(function(result){
          if (result && (result.ok || result.cancelled || result.error)) finish(resolve, result);
        }).catch(function(error){
          finish(resolve, { ok: false, error: error && error.message ? error.message : String(error) });
        });
      }, 1200);
      timeoutTimer = setTimeout(function(){
        finish(resolve, { ok: false, cancelled: true, message: '登录等待超时' });
      }, 180000);
    });
  }

  async function openMusicLogin(provider) {
    var result = await invokeOk('open_music_login', { provider: provider });
    console.log('[TauriLogin] open result', provider, result);
    return waitForLoginResult(provider, result);
  }

  async function enterNativeFullscreen() {
    if (!win) return ok();
    fullscreenState.restoreBounds = await captureWindowedBounds();
    fullscreenState.requested = true;
    await win.setFullscreen(true);
    scheduleStateEmit(80);
    scheduleStateEmit(620);
    return ok({ native: true });
  }

  async function exitNativeFullscreen() {
    if (!win) return ok();
    fullscreenState.requested = false;
    var wasFullscreen = false;
    try { wasFullscreen = !!(await win.isFullscreen()); } catch (e) {}
    if (wasFullscreen) await win.setFullscreen(false);
    scheduleStateEmit(80);
    setTimeout(function(){
      restoreWindowedBounds().then(function(){
        scheduleStateEmit(40);
      }).catch(function(){
        scheduleStateEmit(40);
      });
    }, wasFullscreen ? 560 : 40);
    return ok({ native: true });
  }

  window.desktopWindow = {
    isDesktop: true,
    isTauri: true,
    minimize: function(){ return win ? win.minimize() : noOp(); },
    toggleMaximize: async function(){
      if (!win) return ok();
      if (await win.isMaximized()) await win.unmaximize();
      else await win.maximize();
      emitState();
      return ok();
    },
    toggleFullscreen: async function(){
      if (!win) return ok();
      if (await win.isFullscreen()) return exitNativeFullscreen();
      return enterNativeFullscreen();
    },
    exitFullscreenWindowed: async function(){
      return exitNativeFullscreen();
    },
    getState: getState,
    close: function(){ return win ? win.close() : noOp(); },
    openNeteaseMusicLogin: function(){ return openMusicLogin('netease'); },
    clearNeteaseMusicLogin: function(){ return invokeOk('clear_music_login', { provider: 'netease' }); },
    openQQMusicLogin: function(){ return openMusicLogin('qq'); },
    clearQQMusicLogin: function(){ return invokeOk('clear_music_login', { provider: 'qq' }); },
    openUpdateInstaller: function(filePath){
      return invokeOk('open_update_installer', { filePath: String(filePath || '') });
    },
    restartApp: function(){
      if (invoke) return invokeOk('restart_app').then(function(){ return ok(); });
      window.location.reload();
      return noOp();
    },
    getServerStatus: function(){
      return invoke ? invokeOk('server_status') : Promise.resolve(false);
    },
    configureGlobalHotkeys: function(bindings){
      return invokeOk('configure_global_hotkeys', { bindings: Array.isArray(bindings) ? bindings : [] });
    },
    exportJsonFile: function(payload){ return invokeOk('export_json_file', { payload: payload || {} }); },
    importJsonFile: function(){ return invokeOk('import_json_file'); },
    onGlobalHotkey: function(callback){
      if (typeof callback !== 'function') return function(){};
      listeners.globalHotkey.push(callback);
      return function(){
        listeners.globalHotkey = listeners.globalHotkey.filter(function(item){ return item !== callback; });
      };
    },
    setDesktopLyricsEnabled: function(enabled, payload){
      return invokeOk('set_desktop_lyrics_enabled', { enabled: !!enabled, payload: payload || {} });
    },
    updateDesktopLyrics: function(payload){
      return invokeOk('update_desktop_lyrics', { payload: payload || {} });
    },
    setMenuBarLyricsEnabled: function(enabled, payload){
      return invokeOk('set_menu_bar_lyrics_enabled', { enabled: !!enabled, payload: withMacMenuBarGradientIcon(payload || {}) });
    },
    updateMenuBarLyrics: function(payload){
      return invokeOk('update_menu_bar_lyrics', { payload: withMacMenuBarGradientIcon(payload || {}) });
    },
    setWallpaperMode: function(enabled, payload){
      return invokeOk('set_wallpaper_mode', { enabled: !!enabled, payload: payload || {} });
    },
    updateWallpaperMode: function(payload){
      return invokeOk('update_wallpaper_mode', { payload: payload || {} });
    },
    onMenuBarLyricsEnabledState: function(callback){ return addListener('menuBarLyricsEnabled', callback); },
    onDesktopLyricsLockState: function(callback){ return addListener('desktopLyricsLock', callback); },
    onDesktopLyricsEnabledState: function(callback){ return addListener('desktopLyricsEnabled', callback); },
    onStateChange: onStateChange
  };

  document.documentElement.classList.add('desktop-shell-root', 'tauri-shell-root');
  document.addEventListener('DOMContentLoaded', function(){
    document.body.classList.add('desktop-shell', 'tauri-shell');
  });
})();
