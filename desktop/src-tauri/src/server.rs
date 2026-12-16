use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

pub const PORT: u16 = 4848;

struct ServerInner {
    server_child: Option<Child>,
    worker_child: Option<Child>,
    sync_in_flight: bool,
    idle_generation: u64,
}

pub struct ServerManager {
    app_dir: PathBuf,
    data_dir: PathBuf,
    node_bin: Option<PathBuf>,
    inner: Mutex<ServerInner>,
}

impl ServerManager {
    pub fn new(resource_dir: Option<PathBuf>) -> Self {
        let data_dir = resolve_data_dir();
        let _ = fs::create_dir_all(&data_dir);
        let (app_dir, node_bin) = resolve_app_and_node(resource_dir.as_deref());
        Self {
            app_dir,
            data_dir,
            node_bin,
            inner: Mutex::new(ServerInner {
                server_child: None,
                worker_child: None,
                sync_in_flight: false,
                idle_generation: 0,
            }),
        }
    }

    pub fn db_path(&self) -> PathBuf {
        self.data_dir.join("token-board.sqlite")
    }

    pub fn cancel_idle_shutdown(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.idle_generation = guard.idle_generation.wrapping_add(1);
        }
    }

    pub fn is_healthy(&self) -> bool {
        let addr = SocketAddr::from(([127, 0, 0, 1], PORT));
        let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(450)) else {
            return false;
        };
        let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
        let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
        let req = format!(
            "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
            PORT
        );
        if stream.write_all(req.as_bytes()).is_err() {
            return false;
        }
        let mut buf = [0u8; 512];
        let Ok(n) = stream.read(&mut buf) else {
            return false;
        };
        let resp = String::from_utf8_lossy(&buf[..n]);
        (resp.starts_with("HTTP/1.1 200") || resp.starts_with("HTTP/1.0 200"))
            && resp.contains("\"service\":\"tokenboard\"")
    }

    pub fn ensure_server_running(&self) -> Result<(), String> {
        self.cancel_idle_shutdown();
        if self.is_healthy() {
            return Ok(());
        }

        let node_bin = self
            .node_bin
            .clone()
            .ok_or_else(|| "Bundled or system Node.js runtime not found".to_string())?;
        let server_script = self.app_dir.join("server").join("index.mjs");
        if !server_script.exists() {
            return Err(format!("Missing server script at {}", server_script.display()));
        }
        let _ = fs::create_dir_all(&self.data_dir);

        {
            let mut guard = self.inner.lock().map_err(|e| e.to_string())?;
            let already_running = match guard.server_child.as_mut() {
                Some(child) => matches!(child.try_wait(), Ok(None)),
                None => false,
            };
            if !already_running {
                guard.server_child = None;
                let mut cmd = Command::new(&node_bin);
                cmd.arg(&server_script).arg("--no-bg-sync");
                configure_node_command(&mut cmd, &self.app_dir, &self.data_dir);

                if let Some((out_file, err_file)) = open_rotated_log_files(&self.data_dir) {
                    cmd.stdout(Stdio::from(out_file));
                    cmd.stderr(Stdio::from(err_file));
                } else {
                    cmd.stdout(Stdio::null());
                    cmd.stderr(Stdio::null());
                }

                let child = cmd
                    .spawn()
                    .map_err(|e| format!("Failed to start TokenBoard server: {}", e))?;
                guard.server_child = Some(child);
            }
        }

        // Wait up to 7.5s for /api/health (typically responds in <150ms)
        for _ in 0..50 {
            if self.is_healthy() {
                return Ok(());
            }
            if let Ok(mut guard) = self.inner.lock() {
                if let Some(child) = guard.server_child.as_mut() {
                    if let Ok(Some(status)) = child.try_wait() {
                        guard.server_child = None;
                        return Err(format!("TokenBoard server exited early ({})", status));
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(150));
        }

        // Clean up stalled child if startup timed out so no zombie Node process leaks
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mut child) = guard.server_child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        Err("TokenBoard server startup timed out (check logs/server.log)".to_string())
    }

    pub fn schedule_idle_shutdown(self: &Arc<Self>, app: AppHandle) {
        let gen = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            if guard.server_child.is_none() {
                return;
            }
            guard.idle_generation = guard.idle_generation.wrapping_add(1);
            guard.idle_generation
        };

        let delay_secs = std::env::var("TOKEN_BOARD_IDLE_SHUTDOWN_SEC")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|&v| v >= 2)
            .unwrap_or(150);

        let mgr = Arc::clone(self);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(delay_secs));
            if app.get_webview_window("dashboard").is_some() {
                return;
            }
            if let Ok(mut guard) = mgr.inner.lock() {
                if guard.idle_generation != gen {
                    return;
                }
                if let Some(mut child) = guard.server_child.take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        });
    }

    pub fn run_sync_worker(&self, extra_args: &[&str]) -> bool {
        {
            let Ok(mut guard) = self.inner.lock() else {
                return false;
            };
            if guard.sync_in_flight {
                return false;
            }
            guard.sync_in_flight = true;
        }

        let res = self.run_sync_worker_impl(extra_args);

        if let Ok(mut guard) = self.inner.lock() {
            guard.sync_in_flight = false;
        }
        res
    }

    fn run_sync_worker_impl(&self, extra_args: &[&str]) -> bool {
        let Some(node_bin) = self.node_bin.as_ref() else {
            return false;
        };
        let worker_script = self.app_dir.join("server").join("sync-worker.mjs");
        if !worker_script.exists() {
            return false;
        }
        let _ = fs::create_dir_all(&self.data_dir);

        let mut cmd = Command::new(node_bin);
        cmd.arg(&worker_script);
        for a in extra_args {
            cmd.arg(a);
        }
        configure_node_command(&mut cmd, &self.app_dir, &self.data_dir);
        cmd.stdout(Stdio::null());
        cmd.stderr(Stdio::null());

        let Ok(child) = cmd.spawn() else {
            return false;
        };
        if let Ok(mut guard) = self.inner.lock() {
            guard.worker_child = Some(child);
        } else {
            return false;
        }

        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            {
                let Ok(mut guard) = self.inner.lock() else {
                    return false;
                };
                match guard.worker_child.as_mut() {
                    Some(ch) => match ch.try_wait() {
                        Ok(Some(st)) => {
                            guard.worker_child = None;
                            return st.success();
                        }
                        Ok(None) => {
                            if Instant::now() >= deadline {
                                let _ = ch.kill();
                                let _ = ch.wait();
                                guard.worker_child = None;
                                return false;
                            }
                        }
                        Err(_) => {
                            guard.worker_child = None;
                            return false;
                        }
                    },
                    None => return false,
                }
            }
            std::thread::sleep(Duration::from_millis(150));
        }
    }

    pub fn stop_all(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.idle_generation = guard.idle_generation.wrapping_add(1);
            if let Some(mut child) = guard.server_child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
            if let Some(mut worker) = guard.worker_child.take() {
                let _ = worker.kill();
                let _ = worker.wait();
            }
        }
    }
}

fn configure_node_command(cmd: &mut Command, app_dir: &Path, data_dir: &Path) {
    cmd.current_dir(data_dir);
    cmd.env("PORT", PORT.to_string());
    cmd.env("HOST", "127.0.0.1");
    cmd.env("TOKEN_BOARD_DATA_DIR", data_dir);
    cmd.env("TOKEN_BOARD_WEB_DIR", app_dir.join("dist-web"));

    // Strip ephemeral proxy vars if launched from an automated agent terminal
    if std::env::var_os("ANTIGRAVITY_AGENT").is_some() {
        for key in [
            "http_proxy",
            "https_proxy",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "all_proxy",
            "ALL_PROXY",
            "SSL_CERT_FILE",
            "NODE_EXTRA_CA_CERTS",
            "CURL_CA_BUNDLE",
        ] {
            cmd.env_remove(key);
        }
    }

    // Prevent black console window flashes on Windows when spawning node.exe!
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

fn open_rotated_log_files(data_dir: &Path) -> Option<(fs::File, fs::File)> {
    let log_dir = data_dir.join("logs");
    let _ = fs::create_dir_all(&log_dir);
    let log_path = log_dir.join("server.log");
    if let Ok(meta) = fs::metadata(&log_path) {
        if meta.len() > 2 * 1024 * 1024 {
            let old_path = log_dir.join("server.log.old");
            let _ = fs::remove_file(&old_path);
            let _ = fs::rename(&log_path, &old_path);
        }
    }
    let out = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .ok()?;
    let err = out.try_clone().ok()?;
    Some((out, err))
}

fn resolve_data_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("TOKEN_BOARD_DATA_DIR") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            if !appdata.trim().is_empty() {
                return PathBuf::from(appdata).join("TokenBoard");
            }
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            return PathBuf::from(profile)
                .join("AppData")
                .join("Roaming")
                .join("TokenBoard");
        }
        return PathBuf::from("TokenBoard-Data");
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join("TokenBoard");
        }
        return PathBuf::from("TokenBoard-Data");
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            if !xdg.trim().is_empty() {
                return PathBuf::from(xdg).join("token-board");
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join(".local")
                .join("share")
                .join("token-board");
        }
        PathBuf::from("token-board-data")
    }
}

fn resolve_app_and_node(resource_dir: Option<&Path>) -> (PathBuf, Option<PathBuf>) {
    let node_name = if cfg!(target_os = "windows") {
        "node.exe"
    } else {
        "node"
    };

    let mut app_candidates: Vec<PathBuf> = Vec::new();
    let mut node_candidates: Vec<PathBuf> = Vec::new();

    if let Some(res) = resource_dir {
        app_candidates.push(res.join("resources").join("app"));
        app_candidates.push(res.join("app"));
        node_candidates.push(res.join("resources").join("runtime").join(node_name));
        node_candidates.push(res.join("runtime").join(node_name));
    }

    // Dev-mode fallback when running via `cargo run` inside desktop/src-tauri
    if let Ok(cwd) = std::env::current_dir() {
        app_candidates.push(cwd.clone());
        if let Some(p1) = cwd.parent() {
            app_candidates.push(p1.to_path_buf());
            if let Some(p2) = p1.parent() {
                app_candidates.push(p2.to_path_buf());
            }
        }
    }

    let app_dir = app_candidates
        .into_iter()
        .find(|p| p.join("server").join("index.mjs").exists())
        .unwrap_or_else(|| PathBuf::from("."));

    // Prefer bundled standalone Node; fall back to PATH node only for unbundled dev builds
    let mut node_bin = node_candidates.into_iter().find(|p| p.is_file());
    if node_bin.is_none() {
        if let Ok(path_var) = std::env::var("PATH") {
            for dir in std::env::split_paths(&path_var) {
                let candidate = dir.join(node_name);
                if candidate.is_file() {
                    node_bin = Some(candidate);
                    break;
                }
            }
        }
    }

    (app_dir, node_bin)
}
