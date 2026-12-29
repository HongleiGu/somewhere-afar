# Desktop (Tauri)

`apps/desktop`: Cherry on Windows as a tray app. It's a thin Tauri 2 shell around the same
app every device uses. The window loads it from the hub (`https://afar.tail8fecc3.ts.net/`),
so a server deploy updates the desktop too, and the service worker keeps it working offline.

## Run

```sh
pnpm desktop dev      # build and run (first build ~3 min)
pnpm desktop build    # installer: src-tauri/target/release/bundle/nsis/Cherry_*-setup.exe
pnpm desktop icons    # regenerate src-tauri/icons from apps/client/public/icon.svg
```

- Needs Rust (1.92 or later), the MSVC build tools and WebView2 (built into Windows 11).
  `Cargo.lock` is resolved for Rust 1.92; after `cargo update`, run it with
  `CARGO_RESOLVER_INCOMPATIBLE_RUST_VERSIONS=fallback` to stay there.
- Another hub: `AFAR_APP_URL=https://<host>/ pnpm desktop build`.
- **It signs in on its own.** Its WebView2 storage is separate from Edge's, so it's a
  device of its own: `ssh afar 'cd somewhere-afar && pnpm hub device add desktop'` and
  paste the token in its Settings. (The connect link would open in the browser instead.)

## What the shell does

- **Tray.** Left-click opens the window; the menu has *Open Cherry* and *Quit*. Closing
  the window only hides it, so the app (and soon the pet) keeps running.
- **One instance.** Starting it again focuses the running one
  (`tauri-plugin-single-instance`).
- **Window size and position** are remembered (`tauri-plugin-window-state`).
- **Links out** (arXiv, ...) open in the default browser; only the hub's own pages stay in
  the window.

## Next

1. The pet window: small, transparent, always on top, standing on the taskbar and moving
   with her as she walks. It runs the pet engine, so reminders work with the main window
   closed.
2. Native toasts (`tauri-plugin-notification`, through a capability limited to the hub's
   origin) and start at login (`tauri-plugin-autostart`).
