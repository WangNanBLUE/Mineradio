use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::{
    env, fs,
    net::{TcpStream, ToSocketAddrs},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::webview::{Cookie, NewWindowResponse};
use tauri::{
    image::Image, AppHandle, Emitter, LogicalPosition, Manager, PhysicalPosition, PhysicalSize,
    State, Url, WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

struct MineradioServer {
    child: Mutex<Option<Child>>,
}

struct MineradioHotkeys {
    actions: Mutex<HashMap<u32, String>>,
}

struct DesktopLyricsRuntime {
    state: Mutex<Value>,
    user_position: Mutex<Option<PhysicalPosition<i32>>>,
    pointer_capture: Mutex<bool>,
    hot_bounds: Mutex<Option<OverlayBounds>>,
}

struct WallpaperRuntime {
    state: Mutex<Value>,
}

struct MenuBarLyricsRuntime {
    state: Mutex<Value>,
    trays: Mutex<MenuBarLyricsTrays>,
}

struct LoginRuntime {
    pending: Mutex<HashMap<String, LoginPending>>,
}

struct LoginPending {
    provider: LoginProvider,
    completed: bool,
}

#[derive(Debug, Clone, Copy)]
enum LoginProvider {
    Netease,
    Qq,
}

#[derive(Default)]
struct MenuBarLyricsTrays {
    text: Option<TrayIcon>,
    prev: Option<TrayIcon>,
    play: Option<TrayIcon>,
    next: Option<TrayIcon>,
    last_title: String,
}

#[derive(Debug, Clone, Serialize)]
struct HotkeyActionEvent {
    action: String,
}

#[derive(Debug, Deserialize)]
struct HotkeyBinding {
    action: String,
    accelerator: String,
}

#[derive(Debug, Serialize)]
struct HotkeyConflict {
    #[serde(rename = "sourceName")]
    source_name: String,
    #[serde(rename = "sourceIcon")]
    source_icon: String,
    reason: String,
}

#[derive(Debug, Serialize)]
struct HotkeyResult {
    action: String,
    accelerator: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    conflict: Option<HotkeyConflict>,
}

#[derive(Debug, Serialize)]
struct ConfigureHotkeysResult {
    ok: bool,
    results: Vec<HotkeyResult>,
}

#[derive(Debug, Serialize)]
struct CommandResult {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct LoginResult {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    cookie: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reused: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    partial: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cancelled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ExportJsonPayload {
    #[serde(rename = "defaultName")]
    default_name: Option<String>,
    text: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct OverlayBounds {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
}

#[derive(Debug, Serialize)]
struct FileDialogResult {
    ok: bool,
    canceled: bool,
    #[serde(rename = "filePath", skip_serializing_if = "Option::is_none")]
    file_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn server_is_listening() -> bool {
    let Ok(mut addrs) = ("127.0.0.1", 3000).to_socket_addrs() else {
        return false;
    };
    let Some(addr) = addrs.next() else {
        return false;
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(350)).is_ok()
}

fn server_script_candidates(app: &tauri::App) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join("server.js"));
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("server.js"));
    }
    candidates
}

fn app_user_data_dir(app: &tauri::App) -> Option<PathBuf> {
    app.path().app_data_dir().ok()
}

fn node_binary_candidates(app: &tauri::App) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join("node/bin/node"));
        candidates.push(resource_dir.join("node/bin/node.exe"));
    }
    if let Ok(node_binary) = env::var("NODE_BINARY") {
        candidates.push(PathBuf::from(node_binary));
    }
    if let Ok(path) = env::var("PATH") {
        for dir in env::split_paths(&path) {
            candidates.push(dir.join("node"));
        }
    }
    candidates.push(PathBuf::from("/opt/homebrew/bin/node"));
    candidates.push(PathBuf::from("/usr/local/bin/node"));
    candidates.push(PathBuf::from("/usr/bin/node"));
    if let Ok(home) = env::var("HOME") {
        let nvm_root = PathBuf::from(home).join(".nvm/versions/node");
        if let Ok(versions) = fs::read_dir(nvm_root) {
            let mut version_bins = versions
                .flatten()
                .map(|entry| entry.path().join("bin/node"))
                .collect::<Vec<_>>();
            version_bins.sort();
            version_bins.reverse();
            candidates.extend(version_bins);
        }
    }
    candidates
}

fn find_node_binary(app: &tauri::App) -> Option<PathBuf> {
    node_binary_candidates(app)
        .into_iter()
        .find(|path| path.is_file())
}

fn start_mineradio_server(app: &tauri::App) -> Option<Child> {
    if server_is_listening() {
        return None;
    }
    let server_script = server_script_candidates(app)
        .into_iter()
        .find(|path| path.exists())?;
    let Some(node_binary) = find_node_binary(app) else {
        eprintln!(
            "[TauriShell] failed to start node server: node binary not found; set NODE_BINARY or install Node.js"
        );
        return None;
    };
    let cwd = server_script.parent().unwrap_or_else(|| Path::new("."));
    let mut command = Command::new(&node_binary);
    command
        .arg(&server_script)
        .current_dir(cwd)
        .env("HOST", "127.0.0.1")
        .env("PORT", "3000");
    if let Some(user_data_dir) = app_user_data_dir(app) {
        command
            .env("MINERADIO_USER_DATA_DIR", &user_data_dir)
            .env("COOKIE_FILE", user_data_dir.join(".cookie"))
            .env("QQ_COOKIE_FILE", user_data_dir.join(".qq-cookie"))
            .env("MINERADIO_UPDATE_DIR", user_data_dir.join("updates"))
            .env("MINERADIO_BEAT_CACHE_DIR", user_data_dir.join("beatmaps"));
    }
    match command
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
    {
        Ok(child) => Some(child),
        Err(error) => {
            eprintln!(
                "[TauriShell] failed to start node server with {}: {error}",
                node_binary.display()
            );
            None
        }
    }
}

#[tauri::command]
fn server_status() -> bool {
    server_is_listening()
}

#[tauri::command]
fn open_external(target: String) -> Result<(), String> {
    if target.trim().is_empty() {
        return Ok(());
    }
    opener::open(target).map_err(|error| error.to_string())
}

fn canonical_update_path(app: &AppHandle, target: String) -> Result<(PathBuf, PathBuf), String> {
    let update_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("updates");
    let update_dir = fs::canonicalize(&update_dir).map_err(|_| "UPDATE_DIR_MISSING".to_string())?;
    let target = PathBuf::from(target.trim());
    if target.as_os_str().is_empty() {
        return Err("INVALID_UPDATE_PATH".to_string());
    }
    let target = fs::canonicalize(target).map_err(|_| "UPDATE_FILE_MISSING".to_string())?;
    if !target.starts_with(&update_dir) {
        return Err("INVALID_UPDATE_PATH".to_string());
    }
    if !target.is_file() {
        return Err("UPDATE_FILE_MISSING".to_string());
    }
    Ok((target, update_dir))
}

#[tauri::command]
fn open_update_installer(app: AppHandle, file_path: String) -> CommandResult {
    match canonical_update_path(&app, file_path) {
        Ok((target, _update_dir)) => match opener::open(&target) {
            Ok(()) => CommandResult {
                ok: true,
                error: None,
            },
            Err(error) => CommandResult {
                ok: false,
                error: Some(error.to_string()),
            },
        },
        Err(error) => CommandResult {
            ok: false,
            error: Some(error),
        },
    }
}

const NETEASE_LOGIN_URL: &str = "https://music.163.com/#/login";
const QQ_LOGIN_URL: &str = "https://y.qq.com/n/ryqq/profile";
const QQ_PLAYER_URL: &str = "https://y.qq.com/n/ryqq/player";
const NETEASE_COOKIE_PRIORITY: &[&str] = &[
    "MUSIC_U",
    "__csrf",
    "NMTID",
    "MUSIC_A",
    "MUSIC_R_T",
    "MUSIC_R_T.sig",
    "os",
    "osver",
    "appver",
];
const QQ_COOKIE_PRIORITY: &[&str] = &[
    "uin",
    "qqmusic_key",
    "qm_keyst",
    "music_key",
    "psrf_qqopenid",
    "psrf_qqaccess_token",
    "psrf_qqunionid",
    "psrf_musickey_createtime",
    "euin",
    "tmeLoginType",
];

fn login_provider_label(provider: LoginProvider) -> &'static str {
    match provider {
        LoginProvider::Netease => "网易云音乐",
        LoginProvider::Qq => "QQ 音乐",
    }
}

fn login_window_label(provider: LoginProvider) -> &'static str {
    match provider {
        LoginProvider::Netease => "netease-login",
        LoginProvider::Qq => "qq-login",
    }
}

fn login_url(provider: LoginProvider) -> &'static str {
    match provider {
        LoginProvider::Netease => NETEASE_LOGIN_URL,
        LoginProvider::Qq => QQ_LOGIN_URL,
    }
}

fn is_allowed_login_popup_url(provider: LoginProvider, url: &Url) -> bool {
    let Some(host) = url.host_str().map(|host| host.to_ascii_lowercase()) else {
        return false;
    };
    match provider {
        LoginProvider::Netease => {
            host == "163.com"
                || host.ends_with(".163.com")
                || host == "music.163.com"
                || host.ends_with(".music.163.com")
                || host == "netease.com"
                || host.ends_with(".netease.com")
        }
        LoginProvider::Qq => {
            host == "qq.com"
                || host.ends_with(".qq.com")
                || host == "y.qq.com"
                || host.ends_with(".y.qq.com")
        }
    }
}

fn login_data_directory(app: &AppHandle, provider: LoginProvider) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|path| {
        path.join("login-sessions")
            .join(login_window_label(provider))
    })
}

fn is_netease_cookie_domain(domain: &str) -> bool {
    let domain = domain.trim_start_matches('.').to_ascii_lowercase();
    domain == "163.com" || domain.ends_with(".163.com") || domain.ends_with("music.163.com")
}

fn is_qq_cookie_domain(domain: &str) -> bool {
    let domain = domain.trim_start_matches('.').to_ascii_lowercase();
    domain == "qq.com" || domain.ends_with(".qq.com") || domain == "y.qq.com"
}

fn build_cookie_header_for(
    cookies: Vec<Cookie<'static>>,
    domain_matcher: fn(&str) -> bool,
    priority: &[&str],
) -> String {
    let mut picked = BTreeMap::<String, String>::new();
    for cookie in cookies {
        let domain = cookie.domain().unwrap_or("");
        if !domain_matcher(domain) {
            continue;
        }
        let name = cookie.name().trim();
        let value = cookie.value().trim();
        if !name.is_empty() && !value.is_empty() {
            picked.insert(name.to_string(), value.to_string());
        }
    }

    let mut ordered: Vec<(String, String)> = Vec::new();
    for name in priority {
        if let Some(value) = picked.remove(*name) {
            ordered.push((name.to_string(), value));
        }
    }
    for (name, value) in picked {
        ordered.push((name, value));
    }
    ordered
        .into_iter()
        .filter(|(name, value)| !name.is_empty() && !value.is_empty())
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ")
}

fn cookie_has_netease_login(cookie: &str) -> bool {
    cookie.contains("MUSIC_U=")
}

fn cookie_has_qq_login(cookie: &str) -> bool {
    cookie.contains("uin=") || cookie.contains("euin=")
}

fn cookie_has_qq_playback_login(cookie: &str) -> bool {
    cookie_has_qq_login(cookie)
        && (cookie.contains("qqmusic_key=")
            || cookie.contains("qm_keyst=")
            || cookie.contains("music_key="))
}

fn read_login_cookie_header(window: &tauri::WebviewWindow, provider: LoginProvider) -> String {
    let urls = match provider {
        LoginProvider::Netease => &[
            "https://music.163.com/",
            "https://www.163.com/",
            "https://163.com/",
        ][..],
        LoginProvider::Qq => &[
            "https://y.qq.com/",
            "https://i.y.qq.com/",
            "https://qq.com/",
        ][..],
    };
    let mut cookies = Vec::new();
    for url in urls {
        let Ok(url) = Url::parse(url) else {
            continue;
        };
        if let Ok(mut batch) = window.cookies_for_url(url) {
            cookies.append(&mut batch);
        }
    }
    match provider {
        LoginProvider::Netease => {
            build_cookie_header_for(cookies, is_netease_cookie_domain, NETEASE_COOKIE_PRIORITY)
        }
        LoginProvider::Qq => {
            build_cookie_header_for(cookies, is_qq_cookie_domain, QQ_COOKIE_PRIORITY)
        }
    }
}

fn login_cookie_is_ready(provider: LoginProvider, cookie: &str) -> bool {
    match provider {
        LoginProvider::Netease => cookie_has_netease_login(cookie),
        LoginProvider::Qq => cookie_has_qq_playback_login(cookie),
    }
}

fn login_success_result(provider: LoginProvider, cookie: String, reused: bool) -> LoginResult {
    let partial = match provider {
        LoginProvider::Qq => Some(!cookie_has_qq_playback_login(&cookie)),
        LoginProvider::Netease => None,
    };
    LoginResult {
        ok: true,
        cookie: Some(cookie),
        reused: if reused { Some(true) } else { None },
        partial,
        cancelled: None,
        message: None,
        error: None,
    }
}

fn login_cancel_result(provider: LoginProvider) -> LoginResult {
    LoginResult {
        ok: false,
        cookie: None,
        reused: None,
        partial: None,
        cancelled: Some(true),
        message: Some(format!("{}登录窗口已关闭", login_provider_label(provider))),
        error: None,
    }
}

fn emit_login_result(app: &AppHandle, label: &str, result: LoginResult) {
    eprintln!(
        "[TauriLogin] emit result label={label} ok={} cancelled={:?} error={:?} message={:?}",
        result.ok, result.cancelled, result.error, result.message
    );
    if let Some(window) = app.get_webview_window("main") {
        let event = format!("mineradio-login-result-{label}");
        let _ = window.emit(&event, result);
    }
}

fn complete_login_if_ready(app: &AppHandle, provider: LoginProvider, reused: bool) -> bool {
    let label = login_window_label(provider);
    let Some(window) = app.get_webview_window(label) else {
        return false;
    };
    let cookie = read_login_cookie_header(&window, provider);
    if !login_cookie_is_ready(provider, &cookie) {
        return false;
    }
    eprintln!(
        "[TauriLogin] cookie ready provider={} reused={reused} cookie_bytes={}",
        login_window_label(provider),
        cookie.len()
    );
    if let Some(runtime) = app.try_state::<LoginRuntime>() {
        if let Ok(mut pending) = runtime.pending.lock() {
            if let Some(entry) = pending.get_mut(label) {
                entry.completed = true;
            }
        }
    }
    emit_login_result(app, label, login_success_result(provider, cookie, reused));
    let _ = window.close();
    true
}

fn inject_login_helpers(window: &tauri::WebviewWindow, provider: LoginProvider) {
    let script = match provider {
        LoginProvider::Netease => {
            r#"
            setTimeout(() => {
              const docs = [document];
              document.querySelectorAll('iframe').forEach((frame) => {
                try { if (frame.contentDocument) docs.push(frame.contentDocument); } catch (_) {}
              });
              for (const doc of docs) {
                const nodes = Array.from(doc.querySelectorAll('a, button, span, div'));
                const loginNode = nodes.find((node) => {
                  const text = (node.textContent || '').trim();
                  if (!/登录|立即登录/.test(text)) return false;
                  const rect = node.getBoundingClientRect();
                  return rect.width > 0 && rect.height > 0;
                });
                if (loginNode) { loginNode.click(); return; }
              }
            }, 900);
            "#
        }
        LoginProvider::Qq => {
            r#"
            setTimeout(() => {
              const nodes = Array.from(document.querySelectorAll('a, button, span, div'));
              const loginNode = nodes.find((node) => {
                const text = (node.textContent || '').trim();
                if (!/登录|登陆/.test(text)) return false;
                const rect = node.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0;
              });
              if (loginNode) loginNode.click();
            }, 700);
            "#
        }
    };
    let _ = window.eval(script);
}

#[tauri::command]
fn open_music_login(app: AppHandle, runtime: State<LoginRuntime>, provider: String) -> LoginResult {
    let provider = if provider == "qq" {
        LoginProvider::Qq
    } else {
        LoginProvider::Netease
    };
    let label = login_window_label(provider);
    eprintln!("[TauriLogin] open provider={label}");
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.show();
        let _ = window.set_focus();
        let cookie = read_login_cookie_header(&window, provider);
        if login_cookie_is_ready(provider, &cookie) {
            return login_success_result(provider, cookie, true);
        }
        return LoginResult {
            ok: false,
            cookie: None,
            reused: None,
            partial: None,
            cancelled: None,
            message: Some("登录窗口已打开，请完成扫码确认".to_string()),
            error: None,
        };
    }

    let login_url = match login_url(provider).parse() {
        Ok(url) => url,
        Err(error) => {
            return LoginResult {
                ok: false,
                cookie: None,
                reused: None,
                partial: None,
                cancelled: None,
                message: None,
                error: Some(format!("invalid login url: {error}")),
            };
        }
    };
    let url = WebviewUrl::External(login_url);

    let app_for_load = app.clone();
    let app_for_close = app.clone();
    let app_for_popup = app.clone();
    let builder = WebviewWindowBuilder::new(&app, label, url)
        .title(format!("{}登录", login_provider_label(provider)))
        .inner_size(940.0, 760.0)
        .min_inner_size(760.0, 560.0)
        .center()
        .resizable(true)
        .decorations(true)
        .visible(false)
        .on_navigation(move |url| {
            eprintln!("[TauriLogin] navigation provider={label} url={url}");
            true
        })
        .on_new_window(move |url, _features| {
            eprintln!("[TauriLogin] new-window provider={label} url={url}");
            if is_allowed_login_popup_url(provider, &url) {
                if let Some(window) = app_for_popup.get_webview_window(label) {
                    let script = format!(
                        "location.href = {};",
                        serde_json::to_string(url.as_str()).unwrap_or_else(|_| "\"\"".to_string())
                    );
                    let _ = window.eval(&script);
                }
            } else {
                let _ = opener::open(url.as_str());
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |window, _payload| {
            eprintln!(
                "[TauriLogin] page-load provider={}",
                login_window_label(provider)
            );
            inject_login_helpers(&window, provider);
            if !complete_login_if_ready(&app_for_load, provider, false)
                && matches!(provider, LoginProvider::Qq)
            {
                let cookie = read_login_cookie_header(&window, provider);
                if cookie_has_qq_login(&cookie) && !cookie_has_qq_playback_login(&cookie) {
                    let _ = window.eval(&format!(
                        "setTimeout(() => {{ location.href = '{}'; }}, 900);",
                        QQ_PLAYER_URL
                    ));
                }
            }
        });

    let builder = if let Some(data_dir) = login_data_directory(&app, provider) {
        builder.data_directory(data_dir)
    } else {
        builder
    };
    let window = match builder.build() {
        Ok(window) => window,
        Err(error) => {
            eprintln!("[TauriLogin] build failed provider={label} error={error}");
            return LoginResult {
                ok: false,
                cookie: None,
                reused: None,
                partial: None,
                cancelled: None,
                message: None,
                error: Some(error.to_string()),
            };
        }
    };

    if let Ok(mut pending) = runtime.pending.lock() {
        pending.insert(
            label.to_string(),
            LoginPending {
                provider,
                completed: false,
            },
        );
    }
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::Destroyed = event {
            let label = login_window_label(provider).to_string();
            let Some(runtime) = app_for_close.try_state::<LoginRuntime>() else {
                return;
            };
            let mut should_cancel = false;
            if let Ok(mut pending) = runtime.pending.lock() {
                if let Some(entry) = pending.remove(&label) {
                    let _provider = entry.provider;
                    should_cancel = !entry.completed;
                }
            }
            if should_cancel {
                emit_login_result(&app_for_close, &label, login_cancel_result(provider));
            }
        }
    });
    let _ = window.show();
    let _ = window.set_focus();
    eprintln!("[TauriLogin] window shown provider={label}");
    LoginResult {
        ok: false,
        cookie: None,
        reused: None,
        partial: None,
        cancelled: None,
        message: Some("登录窗口已打开，请完成扫码确认".to_string()),
        error: None,
    }
}

#[tauri::command]
fn poll_music_login(app: AppHandle, provider: String) -> LoginResult {
    let provider = if provider == "qq" {
        LoginProvider::Qq
    } else {
        LoginProvider::Netease
    };
    let Some(window) = app.get_webview_window(login_window_label(provider)) else {
        return login_cancel_result(provider);
    };
    let cookie = read_login_cookie_header(&window, provider);
    if login_cookie_is_ready(provider, &cookie) {
        if let Some(runtime) = app.try_state::<LoginRuntime>() {
            if let Ok(mut pending) = runtime.pending.lock() {
                if let Some(entry) = pending.get_mut(login_window_label(provider)) {
                    entry.completed = true;
                }
            }
        }
        let _ = window.close();
        return login_success_result(provider, cookie, false);
    }
    if matches!(provider, LoginProvider::Qq)
        && cookie_has_qq_login(&cookie)
        && !cookie_has_qq_playback_login(&cookie)
    {
        let _ = window.eval(&format!(
            "setTimeout(() => {{ location.href = '{}'; }}, 250);",
            QQ_PLAYER_URL
        ));
    }
    LoginResult {
        ok: false,
        cookie: None,
        reused: None,
        partial: None,
        cancelled: None,
        message: Some("WAITING".to_string()),
        error: None,
    }
}

#[tauri::command]
fn clear_music_login(app: AppHandle, provider: String) -> CommandResult {
    let provider = if provider == "qq" {
        LoginProvider::Qq
    } else {
        LoginProvider::Netease
    };
    if let Some(window) = app.get_webview_window(login_window_label(provider)) {
        let _ = window.clear_all_browsing_data();
        let _ = window.close();
    }
    if let Some(data_dir) = login_data_directory(&app, provider) {
        let _ = fs::remove_dir_all(data_dir);
    }
    CommandResult {
        ok: true,
        error: None,
    }
}

#[tauri::command]
fn restart_app(app: AppHandle) {
    app.restart();
}

fn parse_accelerator(accelerator: &str) -> Option<Shortcut> {
    accelerator.parse::<Shortcut>().ok()
}

fn hotkey_conflict(reason: &str) -> HotkeyConflict {
    HotkeyConflict {
        source_name: "系统 / 其他软件".to_string(),
        source_icon: "warning".to_string(),
        reason: reason.to_string(),
    }
}

#[tauri::command]
fn configure_global_hotkeys(
    app: AppHandle,
    hotkeys: State<MineradioHotkeys>,
    bindings: Vec<HotkeyBinding>,
) -> ConfigureHotkeysResult {
    let shortcut_manager = app.global_shortcut();
    let _ = shortcut_manager.unregister_all();
    if let Ok(mut actions) = hotkeys.actions.lock() {
        actions.clear();
    }
    let mut results = Vec::new();
    for binding in bindings {
        let action = binding.action.trim().to_string();
        let accelerator = binding.accelerator.trim().to_string();
        if action.is_empty() || accelerator.is_empty() {
            continue;
        }
        let Some(shortcut) = parse_accelerator(&accelerator) else {
            results.push(HotkeyResult {
                action,
                accelerator,
                ok: false,
                conflict: Some(hotkey_conflict("该组合键暂不支持")),
            });
            continue;
        };
        match shortcut_manager.register(shortcut) {
            Ok(()) => {
                if let Ok(mut actions) = hotkeys.actions.lock() {
                    actions.insert(shortcut.id(), action.clone());
                }
                results.push(HotkeyResult {
                    action,
                    accelerator,
                    ok: true,
                    conflict: None,
                });
            }
            Err(_) => results.push(HotkeyResult {
                action,
                accelerator,
                ok: false,
                conflict: Some(hotkey_conflict("该组合键已被占用或被系统保留")),
            }),
        }
    }
    ConfigureHotkeysResult { ok: true, results }
}

fn clamp_number(value: Option<f64>, min: f64, max: f64, fallback: f64) -> f64 {
    let value = value.filter(|value| value.is_finite()).unwrap_or(fallback);
    value.max(min).min(max)
}

fn merge_json_state(base: &mut Value, patch: Value) {
    let Some(base_object) = base.as_object_mut() else {
        *base = patch;
        return;
    };
    let Some(patch_object) = patch.as_object() else {
        return;
    };
    for (key, value) in patch_object {
        base_object.insert(key.clone(), value.clone());
    }
}

fn desktop_lyrics_default_position(payload: &Value) -> LogicalPosition<f64> {
    let y = clamp_number(payload.get("y").and_then(Value::as_f64), 0.08, 0.92, 0.76);
    let x = 180.0;
    let y = 900.0 * y;
    LogicalPosition::new(x, y)
}

fn emit_desktop_lyrics_state(app: &AppHandle, payload: &Value) {
    if let Some(window) = app.get_webview_window("desktop-lyrics") {
        let _ = window.emit("mineradio-desktop-lyrics-state", payload.clone());
    }
}

fn broadcast_desktop_lyrics_enabled_state(app: &AppHandle, enabled: bool) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit(
            "mineradio-desktop-lyrics-enabled-state",
            json!({ "enabled": enabled }),
        );
    }
}

fn broadcast_desktop_lyrics_lock_state(app: &AppHandle, locked: bool) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit(
            "mineradio-desktop-lyrics-lock-state",
            json!({ "locked": locked }),
        );
    }
}

fn apply_desktop_lyrics_mouse_behavior(app: &AppHandle, runtime: &State<DesktopLyricsRuntime>) {
    let Some(window) = app.get_webview_window("desktop-lyrics") else {
        return;
    };
    let locked = runtime
        .state
        .lock()
        .ok()
        .and_then(|state| state.get("clickThrough").and_then(Value::as_bool))
        .unwrap_or(true);
    let pointer_capture = runtime
        .pointer_capture
        .lock()
        .map(|value| *value)
        .unwrap_or(false);
    let should_ignore = locked || !pointer_capture;
    let _ = window.set_ignore_cursor_events(should_ignore);
}

fn create_or_update_desktop_lyrics_window(app: &AppHandle, payload: &Value) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("desktop-lyrics") {
        let _ = window.set_always_on_top(true);
        let _ = window.set_visible_on_all_workspaces(true);
        emit_desktop_lyrics_state(app, payload);
        return Ok(());
    }

    let url = WebviewUrl::External(
        "http://127.0.0.1:3000/desktop-lyrics.html"
            .parse()
            .map_err(|error| format!("invalid desktop lyrics url: {error}"))?,
    );
    let position = desktop_lyrics_default_position(payload);
    let app_for_load = app.clone();
    let window = WebviewWindowBuilder::new(app, "desktop-lyrics", url)
        .title("Mineradio Desktop Lyrics")
        .inner_size(920.0, 190.0)
        .min_inner_size(620.0, 150.0)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .skip_taskbar(true)
        .focused(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .position(position.x, position.y)
        .on_page_load(move |_window, _payload| {
            if let Some(runtime) = app_for_load.try_state::<DesktopLyricsRuntime>() {
                if let Ok(state) = runtime.state.lock() {
                    emit_desktop_lyrics_state(&app_for_load, &state);
                }
            }
        })
        .build()
        .map_err(|error| error.to_string())?;
    let _ = window.set_always_on_top(true);
    let _ = window.set_visible_on_all_workspaces(true);
    if let Some(runtime) = app.try_state::<DesktopLyricsRuntime>() {
        apply_desktop_lyrics_mouse_behavior(app, &runtime);
    }
    emit_desktop_lyrics_state(app, payload);
    Ok(())
}

#[tauri::command]
fn set_desktop_lyrics_enabled(
    app: AppHandle,
    runtime: State<DesktopLyricsRuntime>,
    enabled: bool,
    payload: Value,
) -> CommandResult {
    let mut next_state = payload;
    merge_json_state(&mut next_state, json!({ "enabled": enabled }));
    if let Ok(mut state) = runtime.state.lock() {
        merge_json_state(&mut state, next_state.clone());
        next_state = state.clone();
    }
    if enabled {
        match create_or_update_desktop_lyrics_window(&app, &next_state) {
            Ok(()) => {
                broadcast_desktop_lyrics_enabled_state(&app, true);
                CommandResult {
                    ok: true,
                    error: None,
                }
            }
            Err(error) => CommandResult {
                ok: false,
                error: Some(error),
            },
        }
    } else {
        if let Some(window) = app.get_webview_window("desktop-lyrics") {
            emit_desktop_lyrics_state(&app, &next_state);
            let _ = window.close();
        }
        if let Ok(mut pointer_capture) = runtime.pointer_capture.lock() {
            *pointer_capture = false;
        }
        if let Ok(mut hot_bounds) = runtime.hot_bounds.lock() {
            *hot_bounds = None;
        }
        broadcast_desktop_lyrics_enabled_state(&app, false);
        CommandResult {
            ok: true,
            error: None,
        }
    }
}

#[tauri::command]
fn update_desktop_lyrics(
    app: AppHandle,
    runtime: State<DesktopLyricsRuntime>,
    payload: Value,
) -> CommandResult {
    let mut next_state = payload;
    if let Ok(mut state) = runtime.state.lock() {
        merge_json_state(&mut state, next_state);
        next_state = state.clone();
    }
    let enabled = next_state
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if enabled {
        if let Err(error) = create_or_update_desktop_lyrics_window(&app, &next_state) {
            return CommandResult {
                ok: false,
                error: Some(error),
            };
        }
    } else {
        emit_desktop_lyrics_state(&app, &next_state);
    }
    CommandResult {
        ok: true,
        error: None,
    }
}

#[tauri::command]
fn set_desktop_lyrics_lock_state(
    app: AppHandle,
    runtime: State<DesktopLyricsRuntime>,
    locked: bool,
) -> CommandResult {
    let mut next_state = json!({});
    if let Ok(mut state) = runtime.state.lock() {
        merge_json_state(&mut state, json!({ "clickThrough": locked }));
        next_state = state.clone();
    }
    emit_desktop_lyrics_state(&app, &next_state);
    broadcast_desktop_lyrics_lock_state(&app, locked);
    if locked {
        if let Ok(mut pointer_capture) = runtime.pointer_capture.lock() {
            *pointer_capture = false;
        }
    }
    apply_desktop_lyrics_mouse_behavior(&app, &runtime);
    CommandResult {
        ok: true,
        error: None,
    }
}

#[tauri::command]
fn set_desktop_lyrics_pointer_capture(
    app: AppHandle,
    runtime: State<DesktopLyricsRuntime>,
    active: bool,
) -> CommandResult {
    if let Ok(mut pointer_capture) = runtime.pointer_capture.lock() {
        *pointer_capture = active;
    }
    apply_desktop_lyrics_mouse_behavior(&app, &runtime);
    CommandResult {
        ok: true,
        error: None,
    }
}

#[tauri::command]
fn set_desktop_lyrics_hot_bounds(
    runtime: State<DesktopLyricsRuntime>,
    bounds: OverlayBounds,
) -> CommandResult {
    let left = clamp_number(Some(bounds.left), -2000.0, 4000.0, 0.0);
    let top = clamp_number(Some(bounds.top), -2000.0, 4000.0, 0.0);
    let right = clamp_number(Some(bounds.right), left + 1.0, 6000.0, left + 1.0);
    let bottom = clamp_number(Some(bounds.bottom), top + 1.0, 6000.0, top + 1.0);
    if let Ok(mut hot_bounds) = runtime.hot_bounds.lock() {
        *hot_bounds = Some(OverlayBounds {
            left,
            top,
            right,
            bottom,
        });
    }
    CommandResult {
        ok: true,
        error: None,
    }
}

#[tauri::command]
fn move_desktop_lyrics_by(
    app: AppHandle,
    runtime: State<DesktopLyricsRuntime>,
    dx: f64,
    dy: f64,
) -> CommandResult {
    let Some(window) = app.get_webview_window("desktop-lyrics") else {
        return CommandResult {
            ok: false,
            error: Some("NO_DESKTOP_LYRICS_WINDOW".to_string()),
        };
    };
    let locked = runtime
        .state
        .lock()
        .ok()
        .and_then(|state| state.get("clickThrough").and_then(Value::as_bool))
        .unwrap_or(true);
    if locked {
        return CommandResult {
            ok: false,
            error: Some("DESKTOP_LYRICS_LOCKED".to_string()),
        };
    }
    match window.outer_position() {
        Ok(position) => {
            let next = PhysicalPosition::new(
                position.x + clamp_number(Some(dx), -160.0, 160.0, 0.0).round() as i32,
                position.y + clamp_number(Some(dy), -160.0, 160.0, 0.0).round() as i32,
            );
            if let Err(error) = window.set_position(next) {
                return CommandResult {
                    ok: false,
                    error: Some(error.to_string()),
                };
            }
            if let Ok(mut user_position) = runtime.user_position.lock() {
                *user_position = Some(next);
            }
            CommandResult {
                ok: true,
                error: None,
            }
        }
        Err(error) => CommandResult {
            ok: false,
            error: Some(error.to_string()),
        },
    }
}

#[tauri::command]
fn desktop_lyrics_noop() -> CommandResult {
    CommandResult {
        ok: true,
        error: None,
    }
}

fn emit_wallpaper_state(app: &AppHandle, payload: &Value) {
    if let Some(window) = app.get_webview_window("wallpaper") {
        let _ = window.emit("mineradio-wallpaper-state", payload.clone());
    }
}

fn primary_monitor_geometry(app: &AppHandle) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let Some(monitor) = app.primary_monitor().ok().flatten() else {
        return (
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(1440_u32, 900_u32),
        );
    };
    (*monitor.position(), *monitor.size())
}

fn position_wallpaper_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window("wallpaper") else {
        return;
    };
    let (position, size) = primary_monitor_geometry(app);
    let _ = window.set_position(position);
    let _ = window.set_size(size);
    let _ = window.set_always_on_bottom(true);
    let _ = window.set_skip_taskbar(true);
    let _ = window.set_ignore_cursor_events(true);
}

fn create_or_update_wallpaper_window(app: &AppHandle, payload: &Value) -> Result<(), String> {
    if app.get_webview_window("wallpaper").is_some() {
        position_wallpaper_window(app);
        emit_wallpaper_state(app, payload);
        return Ok(());
    }

    let url = WebviewUrl::External(
        "http://127.0.0.1:3000/wallpaper.html"
            .parse()
            .map_err(|error| format!("invalid wallpaper url: {error}"))?,
    );
    let (position, size) = primary_monitor_geometry(app);
    let app_for_load = app.clone();
    let window = WebviewWindowBuilder::new(app, "wallpaper", url)
        .title("Mineradio Wallpaper")
        .inner_size(size.width as f64, size.height as f64)
        .position(position.x as f64, position.y as f64)
        .decorations(false)
        .transparent(false)
        .shadow(false)
        .resizable(false)
        .skip_taskbar(true)
        .focused(false)
        .always_on_bottom(true)
        .visible_on_all_workspaces(true)
        .on_page_load(move |_window, _payload| {
            if let Some(runtime) = app_for_load.try_state::<WallpaperRuntime>() {
                if let Ok(state) = runtime.state.lock() {
                    emit_wallpaper_state(&app_for_load, &state);
                }
            }
        })
        .build()
        .map_err(|error| error.to_string())?;
    let _ = window.set_ignore_cursor_events(true);
    let _ = window.set_always_on_bottom(true);
    let _ = window.set_skip_taskbar(true);
    let _ = window.set_visible_on_all_workspaces(true);
    position_wallpaper_window(app);
    emit_wallpaper_state(app, payload);
    Ok(())
}

#[tauri::command]
fn set_wallpaper_mode(
    app: AppHandle,
    runtime: State<WallpaperRuntime>,
    enabled: bool,
    payload: Value,
) -> CommandResult {
    let mut next_state = payload;
    merge_json_state(&mut next_state, json!({ "enabled": enabled }));
    if let Ok(mut state) = runtime.state.lock() {
        merge_json_state(&mut state, next_state.clone());
        next_state = state.clone();
    }
    if enabled {
        match create_or_update_wallpaper_window(&app, &next_state) {
            Ok(()) => CommandResult {
                ok: true,
                error: None,
            },
            Err(error) => CommandResult {
                ok: false,
                error: Some(error),
            },
        }
    } else {
        if let Some(window) = app.get_webview_window("wallpaper") {
            emit_wallpaper_state(&app, &next_state);
            let _ = window.close();
        }
        CommandResult {
            ok: true,
            error: None,
        }
    }
}

#[tauri::command]
fn update_wallpaper_mode(
    app: AppHandle,
    runtime: State<WallpaperRuntime>,
    payload: Value,
) -> CommandResult {
    let mut next_state = payload;
    if let Ok(mut state) = runtime.state.lock() {
        merge_json_state(&mut state, next_state);
        next_state = state.clone();
    }
    if next_state
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        if let Err(error) = create_or_update_wallpaper_window(&app, &next_state) {
            return CommandResult {
                ok: false,
                error: Some(error),
            };
        }
    } else {
        emit_wallpaper_state(&app, &next_state);
    }
    CommandResult {
        ok: true,
        error: None,
    }
}

fn menu_bar_lyrics_title(payload: &Value) -> String {
    let text = payload
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let title = payload
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let artist = payload
        .get("artist")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let raw = if !text.is_empty() {
        text.to_string()
    } else if !artist.is_empty() {
        format!("{title} - {artist}")
    } else if !title.is_empty() {
        title.to_string()
    } else {
        String::new()
    };
    let compact = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let max_chars = 26;
    if compact.chars().count() > max_chars {
        let mut out = compact.chars().take(max_chars).collect::<String>();
        out.push('…');
        out
    } else {
        compact
    }
}

fn menu_bar_lyrics_gradient_icon(payload: &Value) -> Option<Image<'static>> {
    let icon = payload.get("gradientIcon")?;
    let width = icon.get("width")?.as_u64()?;
    let height = icon.get("height")?.as_u64()?;
    if !(1..=480).contains(&width) || !(1..=80).contains(&height) {
        return None;
    }
    let expected = width.checked_mul(height)?.checked_mul(4)? as usize;
    if expected > 480 * 80 * 4 {
        return None;
    }
    let source = icon.get("rgba")?.as_array()?;
    if source.len() != expected {
        return None;
    }
    let mut rgba = Vec::with_capacity(expected);
    for value in source {
        let byte = value.as_u64()?;
        if byte > 255 {
            return None;
        }
        rgba.push(byte as u8);
    }
    Some(Image::new_owned(rgba, width as u32, height as u32))
}

fn emit_renderer_action(app: &AppHandle, action: &str) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit(
            "mineradio-global-hotkey-native",
            HotkeyActionEvent {
                action: action.to_string(),
            },
        );
    }
}

fn create_menu_bar_tray(
    app: &AppHandle,
    id: &str,
    title: &str,
    action: &str,
) -> Result<TrayIcon, String> {
    let action = action.to_string();
    let last_click = Arc::new(Mutex::new(Instant::now() - Duration::from_millis(500)));
    TrayIconBuilder::with_id(id)
        .title(title)
        .tooltip(title)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(move |tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state,
                ..
            } = event
            {
                if button_state != MouseButtonState::Up && button_state != MouseButtonState::Down {
                    return;
                }
                if let Ok(mut last) = last_click.lock() {
                    let now = Instant::now();
                    if now.duration_since(*last) < Duration::from_millis(220) {
                        return;
                    }
                    *last = now;
                }
                let app = tray.app_handle().clone();
                if action == "focusMainWindow" {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                } else {
                    emit_renderer_action(&app, &action);
                }
            }
        })
        .build(app)
        .map_err(|error| error.to_string())
}

fn broadcast_menu_bar_lyrics_enabled_state(app: &AppHandle, enabled: bool) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit(
            "mineradio-menu-bar-lyrics-enabled-state",
            json!({ "enabled": enabled }),
        );
    }
}

fn destroy_menu_bar_lyrics_trays(runtime: &State<MenuBarLyricsRuntime>) {
    if let Ok(mut trays) = runtime.trays.lock() {
        if let Some(tray) = trays.text.take() {
            let _ = tray.set_visible(false);
        }
        if let Some(tray) = trays.prev.take() {
            let _ = tray.set_visible(false);
        }
        if let Some(tray) = trays.play.take() {
            let _ = tray.set_visible(false);
        }
        if let Some(tray) = trays.next.take() {
            let _ = tray.set_visible(false);
        }
        trays.last_title.clear();
    }
}

fn ensure_menu_bar_lyrics(
    app: &AppHandle,
    runtime: &State<MenuBarLyricsRuntime>,
    payload: &Value,
) -> Result<(), String> {
    let title = menu_bar_lyrics_title(payload);
    let play_title = if payload
        .get("playing")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        "❚❚"
    } else {
        "▶"
    };
    let mut trays = runtime
        .trays
        .lock()
        .map_err(|_| "MENU_BAR_LYRICS_LOCK_FAILED".to_string())?;
    if trays.next.is_none() {
        trays.next = Some(create_menu_bar_tray(
            app,
            "mineradio-menu-bar-next",
            "▶",
            "nextTrack",
        )?);
    }
    if trays.play.is_none() {
        trays.play = Some(create_menu_bar_tray(
            app,
            "mineradio-menu-bar-play",
            play_title,
            "togglePlay",
        )?);
    }
    if trays.prev.is_none() {
        trays.prev = Some(create_menu_bar_tray(
            app,
            "mineradio-menu-bar-prev",
            "◀",
            "prevTrack",
        )?);
    }
    if trays.text.is_none() {
        trays.text = Some(create_menu_bar_tray(
            app,
            "mineradio-menu-bar-text",
            if title.is_empty() { " " } else { &title },
            "focusMainWindow",
        )?);
        trays.last_title = title.clone();
    }
    if let Some(tray) = &trays.text {
        let _ = tray.set_visible(!title.is_empty());
        #[cfg(target_os = "macos")]
        if let Some(icon) = menu_bar_lyrics_gradient_icon(payload) {
            let _ = tray.set_title(None::<String>);
            let _ = tray.set_icon(Some(icon));
            let _ = tray.set_icon_as_template(false);
            let _ = tray.set_tooltip(Some(title.as_str()));
            trays.last_title = title;
        } else {
            let _ = tray.set_icon(None);
            let _ = tray.set_title(Some(title.clone()));
            let _ = tray.set_tooltip(Some("Mineradio 顶部菜单栏歌词"));
            trays.last_title = title;
        }
        #[cfg(not(target_os = "macos"))]
        if trays.last_title != title {
            let _ = tray.set_title(Some(title.clone()));
            let _ = tray.set_tooltip(Some("Mineradio 顶部菜单栏歌词"));
            trays.last_title = title;
        }
    }
    if let Some(tray) = &trays.play {
        let _ = tray.set_title(Some(play_title));
        let tooltip = if play_title == "❚❚" {
            "暂停"
        } else {
            "播放"
        };
        let _ = tray.set_tooltip(Some(tooltip));
    }
    if let Some(tray) = &trays.prev {
        let _ = tray.set_tooltip(Some("上一首"));
    }
    if let Some(tray) = &trays.next {
        let _ = tray.set_tooltip(Some("下一首"));
    }
    Ok(())
}

#[tauri::command]
fn set_menu_bar_lyrics_enabled(
    app: AppHandle,
    runtime: State<MenuBarLyricsRuntime>,
    enabled: bool,
    payload: Value,
) -> CommandResult {
    let mut next_state = payload;
    merge_json_state(&mut next_state, json!({ "enabled": enabled }));
    if let Ok(mut state) = runtime.state.lock() {
        merge_json_state(&mut state, next_state.clone());
        next_state = state.clone();
    }
    if enabled {
        match ensure_menu_bar_lyrics(&app, &runtime, &next_state) {
            Ok(()) => {
                broadcast_menu_bar_lyrics_enabled_state(&app, true);
                CommandResult {
                    ok: true,
                    error: None,
                }
            }
            Err(error) => CommandResult {
                ok: false,
                error: Some(error),
            },
        }
    } else {
        destroy_menu_bar_lyrics_trays(&runtime);
        broadcast_menu_bar_lyrics_enabled_state(&app, false);
        CommandResult {
            ok: true,
            error: None,
        }
    }
}

#[tauri::command]
fn update_menu_bar_lyrics(
    app: AppHandle,
    runtime: State<MenuBarLyricsRuntime>,
    payload: Value,
) -> CommandResult {
    let mut next_state = payload;
    if let Ok(mut state) = runtime.state.lock() {
        merge_json_state(&mut state, next_state);
        next_state = state.clone();
    }
    if next_state
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        if let Err(error) = ensure_menu_bar_lyrics(&app, &runtime, &next_state) {
            return CommandResult {
                ok: false,
                error: Some(error),
            };
        }
    } else {
        destroy_menu_bar_lyrics_trays(&runtime);
    }
    CommandResult {
        ok: true,
        error: None,
    }
}

fn sanitize_json_file_name(input: Option<String>) -> String {
    let raw = input
        .unwrap_or_else(|| "mineradio-export.json".to_string())
        .trim()
        .chars()
        .map(|ch| match ch {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            _ => ch,
        })
        .collect::<String>();
    let base = if raw.is_empty() {
        "mineradio-export.json".to_string()
    } else {
        raw
    };
    if base.to_ascii_lowercase().ends_with(".json") {
        base
    } else {
        format!("{base}.json")
    }
}

#[tauri::command]
fn export_json_file(payload: Option<ExportJsonPayload>) -> FileDialogResult {
    let payload = payload.unwrap_or(ExportJsonPayload {
        default_name: None,
        text: None,
    });
    let Some(path) = rfd::FileDialog::new()
        .set_title("导出 Mineradio 存档")
        .add_filter("JSON", &["json"])
        .set_file_name(&sanitize_json_file_name(payload.default_name))
        .save_file()
    else {
        return FileDialogResult {
            ok: false,
            canceled: true,
            file_path: None,
            text: None,
            error: None,
        };
    };
    let text = payload.text.unwrap_or_else(|| "{}".to_string());
    match fs::write(&path, text) {
        Ok(()) => FileDialogResult {
            ok: true,
            canceled: false,
            file_path: Some(path.to_string_lossy().to_string()),
            text: None,
            error: None,
        },
        Err(error) => FileDialogResult {
            ok: false,
            canceled: false,
            file_path: Some(path.to_string_lossy().to_string()),
            text: None,
            error: Some(error.to_string()),
        },
    }
}

#[tauri::command]
fn import_json_file() -> FileDialogResult {
    let Some(path) = rfd::FileDialog::new()
        .set_title("导入 Mineradio 存档")
        .add_filter("JSON", &["json"])
        .pick_file()
    else {
        return FileDialogResult {
            ok: false,
            canceled: true,
            file_path: None,
            text: None,
            error: None,
        };
    };
    match fs::read_to_string(&path) {
        Ok(text) => FileDialogResult {
            ok: true,
            canceled: false,
            file_path: Some(path.to_string_lossy().to_string()),
            text: Some(text),
            error: None,
        },
        Err(error) => FileDialogResult {
            ok: false,
            canceled: false,
            file_path: Some(path.to_string_lossy().to_string()),
            text: None,
            error: Some(error.to_string()),
        },
    }
}

pub fn run() {
    tauri::Builder::default()
        .manage(MineradioServer {
            child: Mutex::new(None),
        })
        .manage(MineradioHotkeys {
            actions: Mutex::new(HashMap::new()),
        })
        .manage(DesktopLyricsRuntime {
            state: Mutex::new(json!({ "enabled": false })),
            user_position: Mutex::new(None),
            pointer_capture: Mutex::new(false),
            hot_bounds: Mutex::new(None),
        })
        .manage(WallpaperRuntime {
            state: Mutex::new(json!({ "enabled": false })),
        })
        .manage(MenuBarLyricsRuntime {
            state: Mutex::new(json!({ "enabled": false })),
            trays: Mutex::new(MenuBarLyricsTrays::default()),
        })
        .manage(LoginRuntime {
            pending: Mutex::new(HashMap::new()),
        })
        .setup(|app| {
            let child = start_mineradio_server(app);
            if let Some(child) = child {
                let state = app.state::<MineradioServer>();
                let locked = state.child.lock();
                if let Ok(mut guard) = locked {
                    *guard = Some(child);
                }
            }
            Ok(())
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let action = app
                        .state::<MineradioHotkeys>()
                        .actions
                        .lock()
                        .ok()
                        .and_then(|actions| actions.get(&shortcut.id()).cloned());
                    let Some(action) = action else {
                        return;
                    };
                    let window = match app.get_webview_window("main") {
                        Some(window) => window,
                        None => return,
                    };
                    let _ = window.emit(
                        "mineradio-global-hotkey-native",
                        HotkeyActionEvent { action },
                    );
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            open_external,
            open_update_installer,
            restart_app,
            server_status,
            export_json_file,
            import_json_file,
            configure_global_hotkeys,
            set_desktop_lyrics_enabled,
            update_desktop_lyrics,
            set_desktop_lyrics_lock_state,
            set_desktop_lyrics_pointer_capture,
            set_desktop_lyrics_hot_bounds,
            move_desktop_lyrics_by,
            desktop_lyrics_noop,
            set_wallpaper_mode,
            update_wallpaper_mode,
            set_menu_bar_lyrics_enabled,
            update_menu_bar_lyrics,
            open_music_login,
            poll_music_login,
            clear_music_login,
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                if window.label() == "main" {
                    if let Some(lyrics_window) =
                        window.app_handle().get_webview_window("desktop-lyrics")
                    {
                        let _ = lyrics_window.close();
                    }
                    if let Some(wallpaper_window) =
                        window.app_handle().get_webview_window("wallpaper")
                    {
                        let _ = wallpaper_window.close();
                    }
                    let runtime = window.app_handle().state::<MenuBarLyricsRuntime>();
                    destroy_menu_bar_lyrics_trays(&runtime);
                    let app = window.app_handle();
                    let state: State<MineradioServer> = app.state();
                    let locked = state.child.lock();
                    if let Ok(mut guard) = locked {
                        if let Some(mut child) = guard.take() {
                            let _ = child.kill();
                        }
                    }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("failed to run Mineradio Tauri shell");
}
