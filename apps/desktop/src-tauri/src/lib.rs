// Cherry's desktop shell (docs/desktop.md). The window loads the app from the hub, the same
// PWA every device uses, so a server deploy updates this too. The shell adds what a browser
// tab can't: it lives in the tray, closing only hides it, and a second launch focuses it.
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_window_state::StateFlags;

/// The hub's address on the tailnet. Override at build time: `AFAR_APP_URL=https://... pnpm desktop build`.
const APP_URL: &str = match option_env!("AFAR_APP_URL") {
    Some(url) => url,
    None => "https://afar.tail8fecc3.ts.net/",
};

const MAIN: &str = "main";

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

pub fn run() {
    tauri::Builder::default()
        // First, so a second launch exits before building anything and just focuses this one.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        // Size and position only: whether it's shown is the tray's business.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::all() & !StateFlags::VISIBLE)
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let url: Url = APP_URL.parse()?;
            let origin = url.origin();
            let handle = app.handle().clone();
            WebviewWindowBuilder::new(app, MAIN, WebviewUrl::External(url))
                .title("Cherry")
                .inner_size(1100.0, 760.0)
                .min_inner_size(420.0, 520.0)
                // The app stays in its window; anything else (arXiv links, ...) opens in the browser.
                .on_navigation(move |to| {
                    if to.origin() == origin {
                        return true;
                    }
                    if matches!(to.scheme(), "http" | "https" | "mailto") {
                        let _ = handle.opener().open_url(to.as_str(), None::<&str>);
                    }
                    false
                })
                .build()?;

            let open = MenuItem::with_id(app, "open", "Open Cherry", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            TrayIconBuilder::with_id("tray")
                .icon(app.default_window_icon().cloned().ok_or("no app icon")?)
                .tooltip("Cherry")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, e| match e.id().as_ref() {
                    "open" => show_main(app),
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
