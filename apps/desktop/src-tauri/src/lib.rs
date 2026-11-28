use serde::Serialize;
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, State, WindowEvent};

pub const DEFAULT_HUB_HOST: &str = "127.0.0.1";
pub const DEFAULT_HUB_PORT: u16 = 4848;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HubStatus {
    pub running: bool,
    pub managed_by_tauri: bool,
    pub host: String,
    pub port: u16,
    pub hub_url: String,
    pub ws_url: String,
    pub mode: String,
    pub message: String,
}

pub struct HubProcessState {
    host: Mutex<String>,
    port: u16,
    child: Mutex<Option<Child>>,
    last_message: Mutex<String>,
}

impl Default for HubProcessState {
    fn default() -> Self {
        Self::new(DEFAULT_HUB_HOST.to_string(), DEFAULT_HUB_PORT)
    }
}

impl HubProcessState {
    pub fn new(host: String, port: u16) -> Self {
        Self {
            host: Mutex::new(host),
            port,
            child: Mutex::new(None),
            last_message: Mutex::new("Initialized".to_string()),
        }
    }

    pub fn current_host(&self) -> String {
        self.host
            .lock()
            .map(|h| h.clone())
            .unwrap_or_else(|_| DEFAULT_HUB_HOST.to_string())
    }

    pub fn hub_url(&self) -> String {
        let host = self.current_host();
        let display_host = if host == "0.0.0.0" {
            "127.0.0.1".to_string()
        } else {
            host
        };
        format!("http://{}:{}", display_host, self.port)
    }

    pub fn ws_url(&self) -> String {
        let host = self.current_host();
        let display_host = if host == "0.0.0.0" {
            "127.0.0.1".to_string()
        } else {
            host
        };
        format!("ws://{}:{}/ws", display_host, self.port)
    }

    pub fn is_port_reachable(&self) -> bool {
        let addr_str = format!("127.0.0.1:{}", self.port);
        if let Ok(addr) = addr_str.parse::<SocketAddr>() {
            TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
        } else {
            false
        }
    }

    pub fn status(&self) -> HubStatus {
        let host = self.current_host();
        let managed = self
            .child
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false);
        let running = self.is_port_reachable();
        let message = self
            .last_message
            .lock()
            .map(|m| m.clone())
            .unwrap_or_default();

        let mode = if host == "127.0.0.1" {
            "local-only".to_string()
        } else {
            "lan".to_string()
        };

        HubStatus {
            running,
            managed_by_tauri: managed,
            host,
            port: self.port,
            hub_url: self.hub_url(),
            ws_url: self.ws_url(),
            mode,
            message,
        }
    }

    pub fn set_lan_mode(&self, enabled: bool) -> HubStatus {
        let next_host = if enabled { "0.0.0.0" } else { "127.0.0.1" };
        if let Ok(mut guard) = self.host.lock() {
            *guard = next_host.to_string();
        }
        let was_managed = self
            .child
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false);
        if was_managed {
            self.stop_managed();
            return self.ensure_started();
        }
        self.status()
    }

    pub fn ensure_started(&self) -> HubStatus {
        if self.is_port_reachable() {
            if let Ok(mut msg) = self.last_message.lock() {
                *msg = "Connected to running local @family-os/core hub".to_string();
            }
            return self.status();
        }

        let host = self.current_host();
        if let Some(daemon_path) = resolve_core_daemon_path() {
            let mut cmd = Command::new("node");
            cmd.arg(&daemon_path)
                .env("FAMILY_OS_HOST", &host)
                .env("FAMILY_OS_PORT", self.port.to_string())
                .stdout(Stdio::null())
                .stderr(Stdio::null());

            if let Some(templates_dir) = resolve_templates_dir() {
                cmd.env("FAMILY_OS_TEMPLATES_DIR", templates_dir);
            }
            if let Some(static_dir) = resolve_static_dir() {
                cmd.env("FAMILY_OS_STATIC_DIR", static_dir);
            }

            match cmd.spawn() {
                Ok(child) => {
                    if let Ok(mut guard) = self.child.lock() {
                        *guard = Some(child);
                    }
                    // Briefly wait for the local HTTP server to bind
                    for _ in 0..12 {
                        if self.is_port_reachable() {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(120));
                    }
                    if let Ok(mut msg) = self.last_message.lock() {
                        *msg = format!("Spawned local hub sidecar ({})", daemon_path.display());
                    }
                }
                Err(err) => {
                    if let Ok(mut msg) = self.last_message.lock() {
                        *msg = format!("Could not spawn local hub: {err}");
                    }
                }
            }
        } else if let Ok(mut msg) = self.last_message.lock() {
            *msg = "Local hub daemon not built yet; run `corepack pnpm hub` or `corepack pnpm build`."
                .to_string();
        }

        self.status()
    }

    pub fn stop_managed(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

fn resolve_core_daemon_path() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("packages/core/dist/hub/daemon.js"));
        candidates.push(cwd.join("../../packages/core/dist/hub/daemon.js"));
        candidates.push(cwd.join("../../../packages/core/dist/hub/daemon.js"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("packages/core/dist/hub/daemon.js"));
        }
    }
    candidates.into_iter().find(|p| p.exists())
}

fn resolve_templates_dir() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("templates/bots"));
        candidates.push(cwd.join("../../templates/bots"));
        candidates.push(cwd.join("../../../templates/bots"));
    }
    candidates.into_iter().find(|p| p.exists())
}

fn resolve_static_dir() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("apps/desktop/dist"));
        candidates.push(cwd.join("../dist"));
        candidates.push(cwd.join("../../apps/desktop/dist"));
    }
    candidates
        .into_iter()
        .find(|p| p.join("index.html").exists())
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BiometricAvailability {
    pub available: bool,
    pub implemented: bool,
    pub platform: String,
    pub provider: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BiometricAuthResult {
    pub verified: bool,
    pub implemented: bool,
    pub provider: String,
    pub message: String,
}

fn detect_biometric_platform() -> (&'static str, &'static str) {
    #[cfg(target_os = "windows")]
    {
        ("windows", "Windows Hello")
    }
    #[cfg(target_os = "macos")]
    {
        ("macos", "Touch ID")
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        ("other", "OS Biometrics")
    }
}

#[tauri::command]
fn get_hub_status(state: State<'_, HubProcessState>) -> HubStatus {
    state.status()
}

#[tauri::command]
fn ensure_hub_running(state: State<'_, HubProcessState>) -> HubStatus {
    state.ensure_started()
}

#[tauri::command]
fn stop_managed_hub(state: State<'_, HubProcessState>) -> HubStatus {
    state.stop_managed();
    state.status()
}

#[tauri::command]
fn set_hub_lan_mode(state: State<'_, HubProcessState>, enabled: bool) -> HubStatus {
    state.set_lan_mode(enabled)
}

#[tauri::command]
fn get_biometric_availability() -> BiometricAvailability {
    let (platform, provider) = detect_biometric_platform();
    BiometricAvailability {
        available: false,
        implemented: false,
        platform: platform.to_string(),
        provider: provider.to_string(),
        reason: "OS biometric verification hook is stubbed for a future release; use PIN verification.".to_string(),
    }
}

#[tauri::command]
fn request_biometric_verification(reason: String) -> BiometricAuthResult {
    let (_, provider) = detect_biometric_platform();
    BiometricAuthResult {
        verified: false,
        implemented: false,
        provider: provider.to_string(),
        message: format!(
            "{provider} is not enabled in this build (requested for: {reason}). Fall back to PIN step-up."
        ),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(HubProcessState::default())
        .setup(|app| {
            let hub_state = app.state::<HubProcessState>();
            let initial_status = hub_state.ensure_started();

            // System Tray / Menu Bar stub keeping the local hub alive in host mode
            let open_item = MenuItem::with_id(app, "open", "Open Family OS", true, None::<&str>)?;
            let status_label = format!("Hub: {}:{}", initial_status.host, initial_status.port);
            let status_item = MenuItem::with_id(app, "status", status_label, false, None::<&str>)?;
            let quit_item =
                MenuItem::with_id(app, "quit", "Quit Family OS Hub", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &status_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Family OS — Desktop Family Hub")
                .on_menu_event(|app_handle, event| match event.id.as_ref() {
                    "open" => {
                        if let Some(window) = app_handle.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    "quit" => {
                        app_handle.state::<HubProcessState>().stop_managed();
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app_handle = tray.app_handle();
                        if let Some(window) = app_handle.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app);

            Ok(())
        })
        .on_window_event(|window, event| {
            // Host-mode tray persistence: hide window on close instead of terminating the hub
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_hub_status,
            ensure_hub_running,
            stop_managed_hub,
            set_hub_lan_mode,
            get_biometric_availability,
            request_biometric_verification
        ])
        .run(tauri::generate_context!())
        .expect("error while running Family OS Tauri desktop app");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_to_local_only_hub_binding() {
        let state = HubProcessState::default();
        let status = state.status();
        assert_eq!(status.host, "127.0.0.1");
        assert_eq!(status.port, 4848);
        assert_eq!(status.hub_url, "http://127.0.0.1:4848");
        assert_eq!(status.ws_url, "ws://127.0.0.1:4848/ws");
        assert_eq!(status.mode, "local-only");
        assert!(!status.managed_by_tauri);
    }

    #[test]
    fn reports_lan_mode_when_bound_to_non_loopback() {
        let state = HubProcessState::new("0.0.0.0".to_string(), 4900);
        let status = state.status();
        assert_eq!(status.mode, "lan");
        assert_eq!(status.host, "0.0.0.0");
        assert_eq!(status.hub_url, "http://127.0.0.1:4900");
        assert_eq!(status.ws_url, "ws://127.0.0.1:4900/ws");
    }

    #[test]
    fn toggles_lan_mode_state_cleanly() {
        let state = HubProcessState::new("127.0.0.1".to_string(), 4910);
        assert_eq!(state.status().mode, "local-only");
        let lan = state.set_lan_mode(true);
        assert_eq!(lan.mode, "lan");
        assert_eq!(lan.host, "0.0.0.0");
        let local = state.set_lan_mode(false);
        assert_eq!(local.mode, "local-only");
        assert_eq!(local.host, "127.0.0.1");
    }

    #[test]
    fn biometric_stub_reports_unimplemented_cleanly() {
        let avail = get_biometric_availability();
        assert!(!avail.available);
        assert!(!avail.implemented);
        assert!(!avail.provider.is_empty());

        let auth = request_biometric_verification("Tier 3 lock unlock".to_string());
        assert!(!auth.verified);
        assert!(!auth.implemented);
        assert!(auth.message.contains("Tier 3 lock unlock"));
    }
}
