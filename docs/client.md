# Client (PWA)

`apps/client`: the app for every device, starting with the Windows laptop. It's a
Preact + Vite PWA, installable from Edge or Chrome and usable offline. Later the same
code gets a Tauri shell for the desktop pet window.

## Run

```sh
pnpm client build        # dist/, served by the hub at /
pnpm hub dev             # open http://127.0.0.1:8700
pnpm hub device add laptop   # open the connect link it prints, or paste the token
```

Working on the UI: `pnpm client dev` (Vite on :5173 with hot reload) forwards `/v1`, `/health`
and `/pet-set` to the hub at `HUB_URL` (default `http://127.0.0.1:8700`).

Install it from the address bar ("App available → Install") for its own window and taskbar icon.
Service workers and notifications need a **secure origin**, which means `localhost` or HTTPS.
On the tailnet that's `tailscale serve`'s `https://<vps>.<tailnet>.ts.net`. A plain
`http://100.x.y.z` still works as a web page, but can't install, cache offline or show toasts.

## Screens

- **Chat**: the everyday thread and your topic threads (docs/chat.md); replies stream in as Cherry writes them.
- **Cherry**: the pet, what she's doing, open notices (done / snooze 1 h), focus mode (25/50/90 min) and running jobs.
- **Todos**: add with a due time and priority, tick, edit, delete; done items are folded away.
- **Digest**: the paper-scout digests, rendered from markdown (sanitized) and cached once read.
- **Ideas**: the inbox of research directions: star / doing / done / dismiss, with notes.
- **Settings**: connection, notification permission, the notifier's view (here/away, quiet hours,
  push) with a test push, the pet's name, and sign out.

## Sync (`src/sync/`)

- `state.ts` rebuilds the hub's projections from events with the same rules as
  `apps/hub/src/store.ts`. The UI shows the confirmed state with the unsent events on top.
- `client.ts` handles startup like this:
  1. Load the cached state and the unsent events from IndexedDB, so the app works offline straight away.
  2. Check `GET /health`. On the first run, or if the hub's seq went backwards (it was reset), take the snapshot, ideas and digest list.
  3. Open the WebSocket with `hello {after: seq}`: backlog, `caught_up`, then live events.
- The cached state records the `STATE_VERSION` that built it. After an update that understands new event
  types, an older cache is rebuilt from the hub's snapshot once, because the old version skipped those events.
- Changes are events with a client UUID. They're kept in IndexedDB until the hub echoes them back over
  the socket, and posted only after `welcome`, so an echo can't be missed. Retrying is safe, because the
  hub ignores ids it already has. If the hub rejects one, it's dropped and the reason shows in Settings.
- If the connection drops, it reconnects with backoff (1 s up to 30 s), and right away when the network
  comes back or the tab becomes visible. A revoked token stops the retries and asks you to sign in again.
- **Presence:** any input sends the WS `active` frame (or `POST /v1/presence`), at most every 5 minutes.
- **Toasts:** when the hub marks a notice `outbox.delivered {channel:"device"}`, the window you used in the
  last 7 minutes shows an OS notification, unless you're already looking at it. Cherry's own todo nudges
  do the same. Events replayed during catch-up never toast. In the desktop app, the pet window shows
  every one, used lately or not (docs/desktop.md).

## The pet (`src/pet/`)

- `live.ts` runs the pet engine in the page. Todo reminders come 5 minutes before the deadline and
  right at it, on time (a timer for each deadline), with no gap between them and no daily cap. Its state comes from the synced todos and notices; the
  quiet hours come from `GET /v1/notifier`. Her mood starts fresh on each launch.
- `Stage.tsx` draws the CharacterForge pet set from the hub's `/pet-set/` with the director
  (docs/pet.md). Clicking her pokes her; dragging picks her up by the scruff; letting go drops her.
  When idle she strolls along the floor. If the hub has no pet set, a plain cherry stands in.
- `Bubble.tsx` shows what she's saying, with buttons that fit: **Done** completes the todo or acks the
  notice, and **Later** puts the bubble away. It snoozes nothing: the next reminder still comes.
- The service worker caches the sprite sheets after their first use.

## Not yet

- See docs/desktop.md for what's next on the desktop.
