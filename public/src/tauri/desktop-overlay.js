(function(){
  if (window.desktopOverlay || !window.__TAURI__) return;

  var invoke = window.__TAURI__.core && window.__TAURI__.core.invoke ? window.__TAURI__.core.invoke : null;
  var eventApi = window.__TAURI__.event || null;
  var listeners = { lyrics: [], wallpaper: [] };

  function result(extra) {
    return Promise.resolve(Object.assign({ ok: true }, extra || {}));
  }

  function invokeCommand(command, payload) {
    if (!invoke) return Promise.resolve({ ok: false, error: 'TAURI_INVOKE_UNAVAILABLE' });
    return invoke(command, payload || {});
  }

  if (eventApi && typeof eventApi.listen === 'function') {
    eventApi.listen('mineradio-desktop-lyrics-state', function(event){
      var payload = event && event.payload || {};
      listeners.lyrics.slice().forEach(function(callback){
        try { callback(payload); } catch (e) {}
      });
    }).catch(function(){});
    eventApi.listen('mineradio-wallpaper-state', function(event){
      var payload = event && event.payload || {};
      listeners.wallpaper.slice().forEach(function(callback){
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

  window.desktopOverlay = {
    onLyricsState: function(callback) {
      return addListener('lyrics', callback);
    },
    onWallpaperState: function(callback){
      return addListener('wallpaper', callback);
    },
    setLyricsDrag: function(){ return result(); },
    setLyricsPointerCapture: function(active){
      return invokeCommand('set_desktop_lyrics_pointer_capture', { active: !!active });
    },
    setLyricsHotBounds: function(bounds){
      bounds = bounds || {};
      return invokeCommand('set_desktop_lyrics_hot_bounds', {
        bounds: {
          left: Number(bounds.left) || 0,
          top: Number(bounds.top) || 0,
          right: Number(bounds.right) || 0,
          bottom: Number(bounds.bottom) || 0
        }
      });
    },
    setLyricsLockState: function(locked) {
      return invokeCommand('set_desktop_lyrics_lock_state', { locked: !!locked });
    },
    moveLyricsBy: function(dx, dy) {
      return invokeCommand('move_desktop_lyrics_by', {
        dx: Number(dx) || 0,
        dy: Number(dy) || 0
      });
    },
    closeLyrics: function() {
      return invokeCommand('set_desktop_lyrics_enabled', { enabled: false, payload: {} });
    }
  };
})();
