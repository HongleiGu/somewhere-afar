import { useState } from "preact/hooks";
import { lastError, notifier, pendingCount, status, sync, view } from "../store.ts";
import { askPermission, permission } from "../notify.ts";
import { petSet } from "../pet/live.ts";
import { when } from "../time.ts";

export function SignIn() {
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <section class="signin">
      <h2>Connect this device</h2>
      <p>
        On the hub, run <code>pnpm hub device add &lt;name&gt;</code> and paste the token it prints. It is shown only once and stays
        on this device.
      </p>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await sync.signIn(token.trim());
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <input
          type="password"
          autoComplete="off"
          placeholder="Device token"
          value={token}
          onInput={(e) => setToken(e.currentTarget.value)}
          aria-label="Device token"
        />
        <button type="submit" disabled={busy || !token.trim()}>
          Connect
        </button>
      </form>
      {error && <p class="error">{error}</p>}
    </section>
  );
}

export function Settings() {
  const n = notifier.value;
  const s = view.value;
  const [name, setName] = useState(s.profile.name ?? "Cherry");
  const [push, setPush] = useState<string | null>(null);
  const set = petSet.value;

  return (
    <section class="settings">
      <h2>This device</h2>
      <dl>
        <dt>Hub</dt>
        <dd>
          {location.host} · {status.value}
          {pendingCount.value > 0 && ` · ${pendingCount.value} change${pendingCount.value > 1 ? "s" : ""} not sent yet`}
        </dd>
        {sync.deviceId && (
          <>
            <dt>Device</dt>
            <dd>
              <code>{sync.deviceId}</code>
            </dd>
          </>
        )}
        <dt>Synced to</dt>
        <dd>event {s.seq}</dd>
        {lastError.value && (
          <>
            <dt>Last problem</dt>
            <dd class="error">{lastError.value}</dd>
          </>
        )}
      </dl>

      <h2>Notifications</h2>
      <p class="small muted">
        When you're using this device, Cherry's notices show here as toasts. When you're away they go to your phone (ntfy).
      </p>
      {permission.value === "granted" ? (
        <p>Toasts are on for this browser.</p>
      ) : permission.value === "unsupported" ? (
        <p class="muted">This browser can't show notifications (they need HTTPS or localhost).</p>
      ) : permission.value === "denied" ? (
        <p class="muted">Notifications are blocked for this site; allow them in the browser's site settings.</p>
      ) : (
        <button onClick={() => void askPermission()}>Allow toasts</button>
      )}
      {n && (
        <dl>
          <dt>Quiet hours</dt>
          <dd>{n.quiet_hours ? `${n.quiet_hours.start}–${n.quiet_hours.end} (${n.timezone})` : "off"}</dd>
          <dt>You're</dt>
          <dd>
            {n.present ? "here" : "away"}
            {n.last_active_at && ` · last active ${when(n.last_active_at)}`}
            {n.focus && " · focusing"}
            {n.quiet && " · quiet hours"}
          </dd>
          <dt>Phone push</dt>
          <dd>
            {n.push === "ntfy" ? "ntfy" : "off (NTFY_TOPIC not set on the hub)"}
            {n.push === "ntfy" && (
              <button
                class="small-btn"
                onClick={async () => {
                  setPush("sending…");
                  try {
                    await sync.testPush();
                    setPush("sent");
                  } catch (e) {
                    setPush(e instanceof Error ? e.message : String(e));
                  }
                }}
              >
                Send a test push
              </button>
            )}
            {push && <span class="muted small"> {push}</span>}
          </dd>
        </dl>
      )}
      <p class="small muted">Quiet hours and push settings live in the hub's .env.</p>

      <h2>Pet</h2>
      <form
        class="inline"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) sync.emit("pet_profile.updated", { fields: { name: name.trim() } });
        }}
      >
        <input value={name} maxLength={50} onInput={(e) => setName(e.currentTarget.value)} aria-label="Pet name" />
        <button type="submit">Rename</button>
      </form>
      <p class="small muted">
        {set === "missing"
          ? "No pet set on the hub (PET_SET_DIR), so a plain cherry stands in."
          : set
            ? `Looks: ${set.character} (${set.set} set, ${Object.keys(set.clips).length} clips).`
            : "Loading looks…"}
      </p>

      <h2>Sign out</h2>
      <p class="small muted">Forgets the token and everything cached on this device. Unsent changes are lost.</p>
      <button
        class="danger"
        onClick={() => {
          if (confirm("Sign this device out and clear its cache?")) void sync.signOut();
        }}
      >
        Sign out
      </button>
    </section>
  );
}
