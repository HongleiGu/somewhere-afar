// The desktop shell of somewhere-afar (docs/desktop.md). Both windows load the app from the hub, the same
// PWA every device uses, so a server deploy updates this too. The shell adds what a browser
// tab can't: it lives in the tray, closing only hides it, a second launch focuses it, and
// Cherry stands on the taskbar in a transparent window of her own.
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
};

use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    window::Color,
    AppHandle, Manager, PhysicalPosition, PhysicalSize, State, Url, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_window_state::StateFlags;

/// Passed by the login item: start with only Cherry on the taskbar, the window in the tray.
const HIDDEN_ARG: &str = "--hidden";

/// The hub's address on the tailnet. Override at build time: `AFAR_APP_URL=https://... pnpm desktop build`.
const APP_URL: &str = match option_env!("AFAR_APP_URL") {
    Some(url) => url,
    None => "https://afar.tail8fecc3.ts.net/",
};

const MAIN: &str = "main";
const PET: &str = "pet";
/// The pet strip's height in CSS px: room for her, being lifted a little, and her bubble.
const PET_STRIP_PX: f64 = 320.0;
/// How often the cursor is checked against her, for click-through.
const HIT_POLL: Duration = Duration::from_millis(33);

/// Where Cherry and her bubble are in the pet window, in CSS px: [x, y, w, h]. Set by the page.
#[derive(Default)]
struct PetHits(Mutex<Vec<[f64; 4]>>);

/// Whether Cherry is on the taskbar (the tray toggle). The page can't tell from a hidden window,
/// so the shell tells it: on every page load and every toggle.
static PET_SHOWN: AtomicBool = AtomicBool::new(true);

fn tell_shown(w: &tauri::WebviewWindow) {
    let on = PET_SHOWN.load(Ordering::Relaxed);
    let _ = w.eval(format!("dispatchEvent(new CustomEvent('afar-pet-shown', {{ detail: {on} }}))"));
}

#[tauri::command]
fn pet_hits(rects: Vec<[f64; 4]>, hits: State<PetHits>) {
    *hits.0.lock().unwrap() = rects;
}

/// A reminder from the page. On Windows: the "reminder" kind of notification, with a sound,
/// staying on screen until dismissed (it needs a button for that); a click opens the app.
/// The installed app only: a dev build has no Start-menu entry, so it borrows PowerShell's.
#[tauri::command]
fn pet_toast(app: AppHandle, title: String, body: Option<String>) -> Result<(), String> {
    #[cfg(windows)]
    {
        use tauri_winrt_notification::{Scenario, Sound, Toast};
        let id = if cfg!(debug_assertions) { Toast::POWERSHELL_APP_ID.to_owned() } else { app.config().identifier.clone() };
        let open = app.clone();
        Toast::new(&id)
            .title(&title)
            .text1(body.as_deref().unwrap_or(""))
            .scenario(Scenario::Reminder)
            .sound(Some(Sound::Reminder))
            .add_button("Open somewhere-afar", "open")
            .on_activated(move |_| {
                show_main(&open);
                Ok(())
            })
            .show()
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        use tauri_plugin_notification::NotificationExt;
        let mut n = app.notification().builder().title(title);
        if let Some(body) = body {
            n = n.body(body);
        }
        n.show().map_err(|e| e.to_string())
    }
}

/// What the page decided about reminders and toasts, for when one doesn't show:
/// `%LOCALAPPDATA%\dev.somewhere-afar.cherry\logs\cherry.log`, cut back once it passes 256 KB.
#[tauri::command]
fn pet_log(app: AppHandle, line: String) {
    use std::io::Write;
    let Ok(dir) = app.path().app_log_dir() else { return };
    let path = dir.join("cherry.log");
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > 256 * 1024) {
        let _ = std::fs::remove_file(&path);
    }
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{ms} {}", line.replace('\n', " "));
    }
}

/// Start at login: on by default for the installed app, once. After that it's the tray toggle's,
/// remembered by a marker file. Dev builds never register themselves.
fn first_run_autostart(app: &AppHandle) {
    if cfg!(debug_assertions) {
        return;
    }
    let Ok(dir) = app.path().app_config_dir() else { return };
    let marker = dir.join("autostart-chosen");
    if marker.exists() {
        return;
    }
    if app.autolaunch().enable().is_ok() {
        let _ = std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&marker, b"on"));
    }
}

fn set_autostart(app: &AppHandle, on: bool) {
    let a = app.autolaunch();
    let _ = if on { a.enable() } else { a.disable() };
    if let Ok(dir) = app.path().app_config_dir() {
        let _ = std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(dir.join("autostart-chosen"), if on { "on" } else { "off" }));
    }
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// The app's own pages stay in the window; anything else (arXiv links, ...) opens in the browser.
fn keep_to_app(app: &AppHandle, home: &Url) -> impl Fn(&Url) -> bool + Send + 'static {
    let app = app.clone();
    let origin = home.origin();
    move |to: &Url| {
        if to.origin() == origin {
            return true;
        }
        if matches!(to.scheme(), "http" | "https" | "mailto") {
            let _ = app.opener().open_url(to.as_str(), None::<&str>);
        }
        false
    }
}

/// Cherry's window: a transparent strip along the bottom of the main screen's work area, so she
/// stands on the taskbar. It lets clicks through except where she is (see `watch_cursor`).
fn build_pet(app: &AppHandle, url: &Url) -> tauri::Result<()> {
    let mut pet_url = url.clone();
    pet_url.set_fragment(Some("/pet"));
    let w = WebviewWindowBuilder::new(app, PET, WebviewUrl::External(pet_url))
        .title("somewhere-afar pet")
        .transparent(true)
        .background_color(Color(0, 0, 0, 0))
        .decorations(false)
        .shadow(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .visible(false)
        .on_navigation(keep_to_app(app, url))
        .on_page_load(|w, p| {
            if p.event() == tauri::webview::PageLoadEvent::Finished {
                tell_shown(&w);
            }
        })
        .build()?;
    place_pet(&w)?;
    w.set_ignore_cursor_events(true)?;
    w.show()?;
    Ok(())
}

fn place_pet(w: &tauri::WebviewWindow) -> tauri::Result<()> {
    let Some(monitor) = w.primary_monitor()? else { return Ok(()) };
    let area = monitor.work_area();
    let h = (PET_STRIP_PX * monitor.scale_factor()).round() as u32;
    w.set_size(PhysicalSize::new(area.size.width, h))?;
    w.set_position(PhysicalPosition::new(area.position.x, area.position.y + area.size.height as i32 - h as i32))?;
    Ok(())
}

/// Click-through for the pet strip: catch the mouse only while it's over Cherry or her bubble.
fn watch_cursor(app: AppHandle) {
    thread::spawn(move || {
        let mut catching = false;
        loop {
            thread::sleep(HIT_POLL);
            let Some(w) = app.get_webview_window(PET) else { continue };
            let over = (|| {
                let cursor = app.cursor_position().ok()?;
                let origin = w.inner_position().ok()?;
                let k = w.scale_factor().ok()?;
                let (x, y) = ((cursor.x - origin.x as f64) / k, (cursor.y - origin.y as f64) / k);
                let hits = app.state::<PetHits>();
                let rects = hits.0.lock().ok()?;
                Some(rects.iter().any(|[rx, ry, rw, rh]| x >= *rx && x <= rx + rw && y >= *ry && y <= ry + rh))
            })()
            .unwrap_or(false);
            if over != catching && w.set_ignore_cursor_events(!over).is_ok() {
                catching = over;
            }
        }
    });
}

/// A hidden window's page timers can run a minute late, so the shell keeps time for her: every
/// few seconds it pings the pet page, which ticks if a todo's reminder is due (client pet/live.ts).
const PET_PING: Duration = Duration::from_secs(5);

fn ping_pet(app: AppHandle) {
    thread::spawn(move || loop {
        thread::sleep(PET_PING);
        if let Some(w) = app.get_webview_window(PET) {
            let _ = w.eval("dispatchEvent(new Event('afar-tick'))");
        }
    });
}

pub fn run() {
    tauri::Builder::default()
        // First, so a second launch exits before building anything and just focuses this one.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        // The main window's size and position only: whether it's shown is the tray's business,
        // and the pet strip is placed from the screen each time.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::all() & !StateFlags::VISIBLE)
                .with_denylist(&[PET])
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec![HIDDEN_ARG])))
        .manage(PetHits::default())
        .invoke_handler(tauri::generate_handler![pet_hits, pet_log, pet_toast])
        .setup(|app| {
            let url: Url = APP_URL.parse()?;
            let hidden = std::env::args().any(|a| a == HIDDEN_ARG);
            first_run_autostart(app.handle());
            let handle = app.handle().clone();
            WebviewWindowBuilder::new(app, MAIN, WebviewUrl::External(url.clone()))
                .title("somewhere-afar")
                .inner_size(1100.0, 760.0)
                .min_inner_size(420.0, 520.0)
                .visible(!hidden)
                .on_navigation(keep_to_app(&handle, &url))
                .build()?;
            build_pet(&handle, &url)?;
            watch_cursor(handle.clone());
            ping_pet(handle.clone());

            let open = MenuItem::with_id(app, "open", "Open somewhere-afar", true, None::<&str>)?;
            let pet = CheckMenuItem::with_id(app, "pet", "Pet on the taskbar", true, true, None::<&str>)?;
            let login_on = app.autolaunch().is_enabled().unwrap_or(false);
            let login = CheckMenuItem::with_id(app, "login", "Start at login", !cfg!(debug_assertions), login_on, None::<&str>)?;
            let test = MenuItem::with_id(app, "test", "Test notification", true, None::<&str>)?;
            let reload = MenuItem::with_id(app, "reload", "Reload", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let sep = || PredefinedMenuItem::separator(app);
            let menu = Menu::with_items(app, &[&open, &pet, &login, &sep()?, &test, &reload, &sep()?, &quit])?;
            TrayIconBuilder::with_id("tray")
                .icon(app.default_window_icon().cloned().ok_or("no app icon")?)
                .tooltip("somewhere-afar")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, e| match e.id().as_ref() {
                    "open" => show_main(app),
                    "pet" => {
                        if let Some(w) = app.get_webview_window(PET) {
                            let on = pet.is_checked().unwrap_or(true);
                            PET_SHOWN.store(on, Ordering::Relaxed);
                            let _ = if on { place_pet(&w).and_then(|_| w.show()) } else { w.hide() };
                            tell_shown(&w);
                        }
                    }
                    "login" => set_autostart(app, login.is_checked().unwrap_or(false)),
                    // Through the page's own toast code, the way a reminder goes, skipping only the rules.
                    "test" => {
                        if let Some(w) = app.get_webview_window(PET) {
                            pet_log(app.clone(), "tray: test notification".into());
                            let _ = w.eval("window.afarTestToast?.()");
                        }
                    }
                    // Fetch the app again from the hub, e.g. after a deploy.
                    "reload" => {
                        for w in app.webview_windows().values() {
                            let _ = w.eval("location.reload()");
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, e| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, e| {
            // Closing hides to the tray; Quit in the tray menu really exits.
            if let WindowEvent::CloseRequested { api, .. } = e {
                if window.label() == MAIN {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running somewhere-afar");
}
