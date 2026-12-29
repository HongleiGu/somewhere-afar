// Cherry's desktop shell (docs/desktop.md). Both windows load the app from the hub, the same
// PWA every device uses, so a server deploy updates this too. The shell adds what a browser
// tab can't: it lives in the tray, closing only hides it, a second launch focuses it, and
// Cherry stands on the taskbar in a transparent window of her own.
use std::{sync::Mutex, thread, time::Duration};

use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    window::Color,
    AppHandle, Manager, PhysicalPosition, PhysicalSize, State, Url, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_window_state::StateFlags;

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

#[tauri::command]
fn pet_hits(rects: Vec<[f64; 4]>, hits: State<PetHits>) {
    *hits.0.lock().unwrap() = rects;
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
        .title("Cherry")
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
        .manage(PetHits::default())
        .invoke_handler(tauri::generate_handler![pet_hits])
        .setup(|app| {
            let url: Url = APP_URL.parse()?;
            let handle = app.handle().clone();
            WebviewWindowBuilder::new(app, MAIN, WebviewUrl::External(url.clone()))
                .title("Cherry")
                .inner_size(1100.0, 760.0)
                .min_inner_size(420.0, 520.0)
                .on_navigation(keep_to_app(&handle, &url))
                .build()?;
            build_pet(&handle, &url)?;
            watch_cursor(handle.clone());

            let open = MenuItem::with_id(app, "open", "Open Cherry", true, None::<&str>)?;
            let pet = CheckMenuItem::with_id(app, "pet", "Cherry on the taskbar", true, true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &pet, &PredefinedMenuItem::separator(app)?, &quit])?;
            TrayIconBuilder::with_id("tray")
                .icon(app.default_window_icon().cloned().ok_or("no app icon")?)
                .tooltip("Cherry")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, e| match e.id().as_ref() {
                    "open" => show_main(app),
                    "pet" => {
                        if let Some(w) = app.get_webview_window(PET) {
                            let on = pet.is_checked().unwrap_or(true);
                            let _ = if on { place_pet(&w).and_then(|_| w.show()) } else { w.hide() };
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
        .expect("error while running Cherry");
}
