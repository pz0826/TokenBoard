mod server;
mod sqlite_reader;

use serde::Serialize;
use server::{ServerManager, PORT};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{
    image::Image,
    menu::{CheckMenuItem, CheckMenuItemBuilder, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{NewWindowResponse, WebviewWindowBuilder},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Rect, RunEvent, WebviewUrl,
    WindowEvent,
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_opener::OpenerExt;

const TRAY_ID: &str = "tokenboard-tray";
const WINDOW_LABEL: &str = "dashboard";
const POPOVER_LABEL: &str = "tray-popover";
const POPOVER_W: f64 = 352.0;
const POPOVER_H: f64 = 584.0;

struct AppState {
    server: Arc<ServerManager>,
    summary_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    autostart_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    popover_creating: AtomicBool,
    popover_opened_at: Mutex<Option<Instant>>,
    popover_closed_at: Mutex<Option<Instant>>,
}

struct PopoverCreateGuard(AppHandle);

impl Drop for PopoverCreateGuard {
    fn drop(&mut self) {
        if let Some(st) = self.0.try_state::<AppState>() {
            st.popover_creating.store(false, Ordering::SeqCst);
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PopoverStatePayload {
    snapshot_json: Option<String>,
    autostart: bool,
}

fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn find_monitor_for_rect(app: &AppHandle, rect: &Rect) -> Option<tauri::Monitor> {
    if let Ok(monitors) = app.available_monitors() {
        for mon in &monitors {
            let scale = mon.scale_factor();
            let pos = rect.position.to_physical::<i32>(scale);
            let mpos = mon.position();
            let msize = mon.size();
            if pos.x >= mpos.x
                && pos.x < mpos.x + msize.width as i32
                && pos.y >= mpos.y
                && pos.y < mpos.y + msize.height as i32
            {
                return Some(mon.clone());
            }
        }
    }
    app.primary_monitor().ok().flatten()
}

fn is_local_dashboard_origin(url: &url::Url) -> bool {
    url.scheme() == "http"
        && matches!(url.host_str(), Some("127.0.0.1") | Some("localhost"))
        && url.port_or_known_default() == Some(PORT)
}

fn is_safe_external_url(url: &url::Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

fn close_tray_popover(app: &AppHandle) {
    if let Some(st) = app.try_state::<AppState>() {
        if let Ok(mut guard) = st.popover_closed_at.lock() {
            *guard = Some(Instant::now());
        }
    }
    if let Some(pop) = app.get_webview_window(POPOVER_LABEL) {
        let _ = pop.destroy();
    }
}

fn toggle_tray_popover(app: &AppHandle, click_rect: Rect) {
    // If popover is already open, close it cleanly (standard tray flyout toggle)
    if app.get_webview_window(POPOVER_LABEL).is_some() {
        close_tray_popover(app);
        return;
    }

    // Debounce right after blur-dismiss & prevent duplicate concurrent popover creation on rapid clicks
    let Some(st) = app.try_state::<AppState>() else {
        return;
    };
    if let Ok(guard) = st.popover_closed_at.lock() {
        if let Some(closed_at) = *guard {
            if closed_at.elapsed() < Duration::from_millis(260) {
                return;
            }
        }
    }
    if st.popover_creating.swap(true, Ordering::SeqCst) {
        return;
    }

    let app_bg = app.clone();
    std::thread::spawn(move || {
        let _create_guard = PopoverCreateGuard(app_bg.clone());

        if let Some(existing) = app_bg.get_webview_window(POPOVER_LABEL) {
            let _ = existing.destroy();
        }

        // Compute monitor work-area (excludes taskbar!) and HiDPI-clamped size before building
        let monitor = find_monitor_for_rect(&app_bg, &click_rect);
        let scale = monitor.as_ref().map(|m| m.scale_factor()).unwrap_or(1.0);
        let margin_px = (10.0 * scale).round() as i32;
        let want_w_px = (POPOVER_W * scale).round() as i32;
        let want_h_px = (POPOVER_H * scale).round() as i32;

        let (pop_w_px, pop_h_px) = if let Some(ref mon) = monitor {
            let work = mon.work_area();
            let max_w = (work.size.width as i32 - 2 * margin_px).max(300);
            let max_h = (work.size.height as i32 - 2 * margin_px).max(340);
            (want_w_px.min(max_w), want_h_px.min(max_h))
        } else {
            (want_w_px, want_h_px)
        };

        let init_logical_w = (pop_w_px as f64) / scale;
        let init_logical_h = (pop_h_px as f64) / scale;

        let builder = WebviewWindowBuilder::new(
            &app_bg,
            POPOVER_LABEL,
            WebviewUrl::App("popover.html".into()),
        )
        .title("TokenBoard")
        .inner_size(init_logical_w, init_logical_h)
        .resizable(false)
        .decorations(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .visible(false);

        match builder.build() {
            Ok(win) => {
                let _ = win.set_size(PhysicalSize::new(pop_w_px as u32, pop_h_px as u32));

                let rect_pos = click_rect.position.to_physical::<i32>(scale);
                let rect_size = click_rect.size.to_physical::<u32>(scale);
                let rect_w = rect_size.width as i32;
                let rect_h = rect_size.height as i32;
                let degenerate_rect =
                    rect_pos.x == 0 && rect_pos.y == 0 && rect_w == 0 && rect_h == 0;

                let (mut x, mut y) = if degenerate_rect {
                    if let Some(ref mon) = monitor {
                        let work = mon.work_area();
                        (
                            work.position.x + work.size.width as i32 - pop_w_px - margin_px,
                            work.position.y + work.size.height as i32 - pop_h_px - margin_px,
                        )
                    } else {
                        (margin_px, margin_px)
                    }
                } else {
                    (
                        rect_pos.x + rect_w / 2 - pop_w_px / 2,
                        rect_pos.y - pop_h_px - margin_px,
                    )
                };

                if let Some(ref mon) = monitor {
                    let work = mon.work_area();
                    let min_x = work.position.x + margin_px;
                    let max_x = work.position.x + work.size.width as i32 - pop_w_px - margin_px;
                    x = x.clamp(min_x, max_x.max(min_x));

                    // If tray icon is in the upper half of the monitor, drop down below it instead
                    let mon_pos = mon.position();
                    let mon_size = mon.size();
                    if !degenerate_rect && rect_pos.y < mon_pos.y + (mon_size.height as i32 / 2) {
                        y = rect_pos.y + rect_h + margin_px;
                    }
                    let min_y = work.position.y + margin_px;
                    let max_y = work.position.y + work.size.height as i32 - pop_h_px - margin_px;
                    y = y.clamp(min_y, max_y.max(min_y));
                }

                let _ = win.set_position(PhysicalPosition::new(x, y));

                // Register blur-dismiss listener BEFORE showing so early focus loss is never missed
                let blur_app = app_bg.clone();
                win.on_window_event(move |event| {
                    if let WindowEvent::Focused(false) = event {
                        let within_grace = blur_app
                            .try_state::<AppState>()
                            .and_then(|st| st.popover_opened_at.lock().ok().and_then(|g| *g))
                            .map(|t| t.elapsed() < Duration::from_millis(220))
                            .unwrap_or(false);
                        if !within_grace {
                            close_tray_popover(&blur_app);
                        }
                    }
                });

                if let Some(st) = app_bg.try_state::<AppState>() {
                    if let Ok(mut guard) = st.popover_opened_at.lock() {
                        *guard = Some(Instant::now());
                    }
                }

                let _ = win.show();
                let _ = win.set_focus();

                // Recheck focus right after the 220ms grace window so an early outside click never pins the popover
                let grace_app = app_bg.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(250));
                    if let Some(pop) = grace_app.get_webview_window(POPOVER_LABEL) {
                        if !pop.is_focused().unwrap_or(false) {
                            close_tray_popover(&grace_app);
                        }
                    }
                });
            }
            Err(err) => {
                eprintln!("[tokenboard-desktop] failed to create tray popover: {}", err);
                open_dashboard_window(&app_bg, "overview", None);
            }
        }
    });
}

fn open_dashboard_window(app: &AppHandle, hash: &str, session_id: Option<String>) {
    close_tray_popover(app);
    let app_bg = app.clone();
    let target_hash = hash.to_string();

    // Run on a dedicated thread: per Tauri v2 docs, building a WebviewWindow on the main UI thread
    // on Windows WebView2 can deadlock, while building from a background thread is deadlock-free!
    std::thread::spawn(move || {
        let Some(state) = app_bg.try_state::<AppState>() else {
            return;
        };
        if let Err(err) = state.server.ensure_server_running() {
            eprintln!("[tokenboard-desktop] {}", err);
            return;
        }

        if let Some(existing) = app_bg.get_webview_window(WINDOW_LABEL) {
            if !target_hash.is_empty() || session_id.is_some() {
                let tab = if session_id.is_some() {
                    "session".to_string()
                } else {
                    target_hash.clone()
                };
                let js_tab = serde_json::to_string(&tab).unwrap_or_else(|_| "\"overview\"".to_string());
                let js_sid = match &session_id {
                    Some(s) => serde_json::to_string(s).unwrap_or_else(|_| "null".to_string()),
                    None => "null".to_string(),
                };
                let _ = existing.eval(&format!(
                    "window.__tbNavigate && window.__tbNavigate({}, {});",
                    js_tab, js_sid
                ));
            }
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = existing.set_focus();
            return;
        }

        let url_str = if let Some(ref sid) = session_id {
            format!(
                "http://127.0.0.1:{}/#session/{}",
                PORT,
                percent_encode_component(sid)
            )
        } else if target_hash.is_empty() {
            format!("http://127.0.0.1:{}/#overview", PORT)
        } else {
            format!("http://127.0.0.1:{}/#{}", PORT, target_hash)
        };
        let Ok(parsed_url) = url::Url::parse(&url_str) else {
            return;
        };

        let nav_app = app_bg.clone();
        let popup_app = app_bg.clone();
        let close_app = app_bg.clone();

        let builder = WebviewWindowBuilder::new(&app_bg, WINDOW_LABEL, WebviewUrl::External(parsed_url))
            .title("TokenBoard")
            .inner_size(1280.0, 840.0)
            .min_inner_size(980.0, 660.0)
            .center()
            .resizable(true)
            .on_navigation(move |url| {
                if is_local_dashboard_origin(url) {
                    true
                } else {
                    if is_safe_external_url(url) {
                        let _ = nav_app.opener().open_url(url.as_str(), None::<&str>);
                    }
                    false
                }
            })
            .on_new_window(move |url, _features| {
                if !is_local_dashboard_origin(&url) && is_safe_external_url(&url) {
                    let _ = popup_app.opener().open_url(url.as_str(), None::<&str>);
                }
                NewWindowResponse::Deny
            });

        match builder.build() {
            Ok(win) => {
                let _ = win.set_focus();
                win.on_window_event(move |event| {
                    if let WindowEvent::Destroyed = event {
                        if let Some(st) = close_app.try_state::<AppState>() {
                            st.server.schedule_idle_shutdown(close_app.clone());
                        }
                    }
                });
            }
            Err(err) => {
                eprintln!("[tokenboard-desktop] failed to create dashboard window: {}", err);
            }
        }
    });
}

fn refresh_tray_from_sqlite(app: &AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let db_path = state.server.db_path();
    let Some(summary) = sqlite_reader::read_summary(&db_path) else {
        return;
    };

    let today_tok = sqlite_reader::format_compact_tokens(summary.today_tokens);
    let today_usd = sqlite_reader::format_compact_usd(summary.today_cost_usd);
    let week_tok = sqlite_reader::format_compact_tokens(summary.week_tokens);
    let week_usd = sqlite_reader::format_compact_usd(summary.week_cost_usd);

    let tooltip = format!(
        "TokenBoard · Today {} ({}) · 7D {} ({})",
        today_tok, today_usd, week_tok, week_usd
    );
    let menu_label = format!(
        "Today: {} · {}   (7D: {} · {})",
        today_tok, today_usd, week_tok, week_usd
    );

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(&tooltip));
    }
    if let Ok(guard) = state.summary_item.lock() {
        if let Some(item) = guard.as_ref() {
            let _ = item.set_text(&menu_label);
        }
    };
}

fn trigger_background_sync(app: &AppHandle) {
    let app_bg = app.clone();
    std::thread::spawn(move || {
        let Some(state) = app_bg.try_state::<AppState>() else {
            return;
        };
        let ok = state.server.run_sync_worker(&[]);
        if ok {
            refresh_tray_from_sqlite(&app_bg);
            if let Some(win) = app_bg.get_webview_window(WINDOW_LABEL) {
                let _ = win.eval("window.__tbRefreshData && window.__tbRefreshData();");
            }
        }
        let _ = app_bg.emit_to(POPOVER_LABEL, "popover-refresh", ok);
    });
}

#[tauri::command]
fn popover_get_state(app: AppHandle) -> PopoverStatePayload {
    let snapshot_json = app
        .try_state::<AppState>()
        .and_then(|st| sqlite_reader::read_raw_snapshot(&st.server.db_path()));
    let autostart = app.autolaunch().is_enabled().unwrap_or(false);
    PopoverStatePayload {
        snapshot_json,
        autostart,
    }
}

#[tauri::command]
fn popover_open_dashboard(app: AppHandle, hash: String, session_id: Option<String>) {
    open_dashboard_window(&app, &hash, session_id);
}

#[tauri::command]
fn popover_sync_now(app: AppHandle) {
    trigger_background_sync(&app);
}

#[tauri::command]
fn popover_toggle_autostart(app: AppHandle) -> bool {
    let mgr = app.autolaunch();
    let currently = mgr.is_enabled().unwrap_or(false);
    if currently {
        let _ = mgr.disable();
    } else {
        let _ = mgr.enable();
    }
    let next = mgr.is_enabled().unwrap_or(!currently);
    if let Some(st) = app.try_state::<AppState>() {
        if let Ok(guard) = st.autostart_item.lock() {
            if let Some(item) = guard.as_ref() {
                let _ = item.set_checked(next);
            }
        }
    }
    let _ = app.emit_to(POPOVER_LABEL, "popover-refresh", true);
    next
}

#[tauri::command]
fn popover_close(app: AppHandle) {
    close_tray_popover(&app);
}

#[tauri::command]
fn popover_quit(app: AppHandle) {
    if let Some(st) = app.try_state::<AppState>() {
        st.server.stop_all();
    }
    app.exit(0);
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            open_dashboard_window(app, "overview", None);
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--background"]),
        ))
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            popover_get_state,
            popover_open_dashboard,
            popover_sync_now,
            popover_toggle_autostart,
            popover_close,
            popover_quit
        ])
        .setup(|app| {
            let resource_dir = app.path().resource_dir().ok();
            let server = Arc::new(ServerManager::new(resource_dir));

            let summary_item = MenuItem::with_id(app, "summary", "Today: — · $0.00", false, None::<&str>)?;
            let open_item = MenuItem::with_id(app, "open_dashboard", "Open Dashboard", true, None::<&str>)?;
            let sessions_item = MenuItem::with_id(app, "open_sessions", "Open Sessions", true, None::<&str>)?;
            let settings_item = MenuItem::with_id(app, "open_settings", "Settings & Family Hub", true, None::<&str>)?;
            let sync_item = MenuItem::with_id(app, "sync_now", "Sync Now", true, None::<&str>)?;

            let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);
            let autostart_item = CheckMenuItemBuilder::new("Launch at Login")
                .id("toggle_autostart")
                .checked(autostart_enabled)
                .build(app)?;

            let quit_item = MenuItem::with_id(app, "quit", "Quit TokenBoard", true, None::<&str>)?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let sep3 = PredefinedMenuItem::separator(app)?;

            let tray_menu = Menu::with_items(
                app,
                &[
                    &summary_item,
                    &sep1,
                    &open_item,
                    &sessions_item,
                    &settings_item,
                    &sync_item,
                    &sep2,
                    &autostart_item,
                    &sep3,
                    &quit_item,
                ],
            )?;

            app.manage(AppState {
                server: Arc::clone(&server),
                summary_item: Mutex::new(Some(summary_item)),
                autostart_item: Mutex::new(Some(autostart_item)),
                popover_creating: AtomicBool::new(false),
                popover_opened_at: Mutex::new(None),
                popover_closed_at: Mutex::new(None),
            });

            let tray_icon = Image::from_bytes(include_bytes!("../icons/tray.png"))
                .or_else(|_| {
                    app.default_window_icon()
                        .cloned()
                        .ok_or_else(|| tauri::Error::AssetNotFound("tray icon".into()))
                })?;

            // On Linux AppIndicator merges left/right clicks; on Windows left-click opens the rich flyout popover card,
            // while right-click opens the native context menu.
            let show_menu_on_left = cfg!(target_os = "linux");

            let _tray = TrayIconBuilder::with_id(TRAY_ID)
                .icon(tray_icon)
                .tooltip("TokenBoard")
                .menu(&tray_menu)
                .show_menu_on_left_click(show_menu_on_left)
                .on_menu_event(|app_handle, event| match event.id().as_ref() {
                    "open_dashboard" => open_dashboard_window(app_handle, "overview", None),
                    "open_sessions" => open_dashboard_window(app_handle, "sessions", None),
                    "open_settings" => open_dashboard_window(app_handle, "settings", None),
                    "sync_now" => trigger_background_sync(app_handle),
                    "toggle_autostart" => {
                        let _ = popover_toggle_autostart(app_handle.clone());
                    }
                    "quit" => {
                        popover_quit(app_handle.clone());
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        rect,
                        ..
                    } = event
                    {
                        if !cfg!(target_os = "linux") {
                            toggle_tray_popover(tray.app_handle(), rect);
                        }
                    }
                })
                .build(app)?;

            // Start lightweight SQLite tray poller (60s) + short-lived Node sync worker (5 min)
            let app_loop = app.handle().clone();
            std::thread::spawn(move || {
                refresh_tray_from_sqlite(&app_loop);
                std::thread::sleep(Duration::from_secs(2));
                trigger_background_sync(&app_loop);

                let mut ticks: u64 = 0;
                loop {
                    std::thread::sleep(Duration::from_secs(60));
                    ticks = ticks.wrapping_add(1);
                    refresh_tray_from_sqlite(&app_loop);
                    if ticks % 5 == 0 {
                        trigger_background_sync(&app_loop);
                    }
                }
            });

            // Open Dashboard immediately on interactive launch unless `--background` was passed
            let background = std::env::args().any(|a| a == "--background");
            if !background {
                open_dashboard_window(app.handle(), "overview", None);
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building TokenBoard desktop application");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { api, code, .. } => {
            // Closing the Dashboard window keeps TokenBoard alive in the system tray (~20 MB idle RAM)
            if code.is_none() {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            if let Some(state) = app_handle.try_state::<AppState>() {
                state.server.stop_all();
            }
        }
        _ => {}
    });
}
