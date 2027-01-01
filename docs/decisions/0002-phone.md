# 0002 — Phone: the ntfy app plus our web app

- Status: **accepted** (issue #8)
- Date: 2027-01-01

## Context

Reminders and notices must reach an Android phone while our app is closed. The hub has no
public ports, so everything goes over Tailscale. It's not known whether the phone has Google
Play services, so the setup must not depend on them.

An Android web page can't receive anything in the background, because Android suspends it.
Something native has to hold a connection to the server, or the phone's system push service
must wake the app.

## Decision

Use **two apps**, with no Android code of our own:

- **ntfy** (the official app) receives the pushes from our self-hosted ntfy server
  (`afar-ntfy-1`, tailnet only), with instant delivery. Tapping a notification opens our
  app through the push's click URL.
- **Our web app**, installed from Chrome to the home screen, for the pet, chat and todos.

## Options looked at

| Option | Why not, for now |
|---|---|
| Web Push in our web app (one app) | Chrome delivers it through Google's push service, so it needs Google Play services. |
| Fork of ntfy-android (Apache-2.0) with our app inside (one app) | Kotlin, Gradle and a self-signed APK to maintain. |
| Tauri 2 Android with our own background receiver (one app) | Same native work. The closest existing plugin, `tauri-plugin-background-service` (1.0, MIT/Apache-2.0), doesn't reconnect by itself after Android kills the app, and its notifications can't have buttons. |
| UnifiedPush | Needs a native app to register with a distributor app (ntfy or Sunup). That's still two apps and Android code. |
| Pushy, Firebase (FCM), phone-maker push services | A third party carries every message. Firebase needs Google Play services. The phone makers' services each need a developer account. |
| React Native, Flutter | We'd rewrite the UI and still depend on native background plugins. |

## Consequences

- No Android toolchain, APK or signing to maintain. The phone gets new versions with every
  deploy, like the browser does.
- Notifications come from the ntfy app, with ntfy's buttons, not *Done* / *Snooze*.
- Battery optimisation must be off for Tailscale and for ntfy (see
  [deploy.md](../deploy.md#android)).
- Revisit this if one app becomes worth the native work. Web Push is the cheapest route if
  the phone has Google Play services. The fork or a Tauri plugin is the route otherwise.
