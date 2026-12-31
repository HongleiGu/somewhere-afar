# Desktop (Tauri)

`apps/desktop`: somewhere-afar on Windows as a tray app, with the pet on the taskbar. It's a thin Tauri 2 shell around the same
app every device uses. The window loads it from the hub (`https://afar.tail8fecc3.ts.net/`),
so a server deploy updates the desktop too, and the service worker keeps it working offline.

## Run

```sh
pnpm desktop dev      # build and run (first build ~3 min)
pnpm desktop build    # installer: src-tauri/target/release/bundle/nsis/somewhere-afar_*-setup.exe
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

- **Tray.** Left-click opens the window. The menu: *Open somewhere-afar*, *Pet on the taskbar*,
  *Start at login*, *Test notification*, *Reload* (fetch the app again after a deploy) and
  *Quit*. The tray icon may sit behind the **^** by the clock. Closing the window only
  hides it, so the app and the pet keep running.
- **Pet on the taskbar.** A second window (`#/pet`): transparent, always on top, a strip
  along the bottom of the main screen. She walks on the taskbar; clicks go through except
  where she and her bubble are (the page reports those rects, `pet_hits`). This window runs
  the pet engine, so reminders work with the main window closed, and it's the one that
  notifies. Hiding her from the tray hides the window; the shell tells the page
  (`afar-pet-shown`).
- **Notifications.** Every reminder and hub notice becomes a Windows notification, whether
  she's on the taskbar or not; her bubble shows too. They're sent by the shell's own
  `pet_toast` as Windows *reminders*: a sound, on screen until dismissed, an *Open somewhere-afar*
  button. (`tauri-plugin-notification` sends silent ones gone in 5 seconds; it's kept for
  its permissions and as the fallback for an older shell.) Windows shows them only for the
  installed app, and not while Do Not Disturb is on. Quiet hours still hold reminders.
- **On time while hidden.** A hidden window's page timers can run a minute late, so the
  shell pings the pet page every 5 seconds (`afar-tick`) and a passed deadline is ticked then.
- **Start at login.** On for the installed app the first time it runs, then the tray
  toggle decides (`tauri-plugin-autostart`). It starts with only the pet showing
  (`--hidden`). Dev builds never register themselves.
- **One instance.** Starting it again focuses the running one
  (`tauri-plugin-single-instance`).
- **Window size and position** are remembered (`tauri-plugin-window-state`).
- **Links out** (arXiv, ...) open in the default browser; only the hub's own pages stay in
  the window.

- **What the page may call.** Only the hub's origin (`https://*.ts.net`), and only
  `pet_hits`, `pet_log`, `pet_toast` and the notification plugin's permission and notify
  commands (`capabilities/`).

## When a notification doesn't show

The pet window logs every reminder and what it did with it to
`%LOCALAPPDATA%\dev.somewhere-afar.app\logs\cherry.log` (milliseconds, then the line).
*Test notification* in the tray skips the rules. If the log says `toast shown` and nothing
appeared, look in Notification Center (Win + N), at Do Not Disturb, and at Settings →
System → Notifications → somewhere-afar.

## Installing

The NSIS installer installs for the current user (no admin rights), to any folder.
Reinstalling over it keeps the sign-in.
