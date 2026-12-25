import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Db } from "./db.ts";

/** "device": a client app (the /v1 API). "agent": the brain (Hermes), which may use /mcp only. */
export type Scope = "device" | "agent";
export type Device = { device_id: string; name: string; created_at: string; last_seen_at: string | null; scope: Scope };

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/** Create a device and return its token. The token is shown once; only its hash is stored. */
export function addDevice(db: Db, name: string, scope: Scope = "device"): { device: Device; token: string } {
  const token = (scope === "agent" ? "afar_agent_" : "afar_") + randomBytes(32).toString("base64url");
  const device: Device = { device_id: randomUUID(), name, created_at: new Date().toISOString(), last_seen_at: null, scope };
  db.prepare("INSERT INTO devices (device_id, name, token_hash, created_at, scope) VALUES (?, ?, ?, ?, ?)").run(
    device.device_id, name, hash(token), device.created_at, scope,
  );
  return { device, token };
}

/** Resolve a bearer token to a live device of that scope, recording when it was last seen. */
export function authenticate(db: Db, token: string | undefined, scope: Scope = "device"): Device | null {
  if (!token) return null;
  const row = db
    .prepare(
      "SELECT device_id, name, created_at, last_seen_at, scope FROM devices WHERE token_hash = ? AND revoked_at IS NULL AND scope = ?",
    )
    .get(hash(token), scope) as Device | undefined;
  if (!row) return null;
  db.prepare("UPDATE devices SET last_seen_at = ? WHERE device_id = ?").run(new Date().toISOString(), row.device_id);
  return { ...row };
}

/** Presence heartbeat: the user is actively using this device. */
export function markActive(db: Db, deviceId: string, at: Date = new Date()) {
  db.prepare("UPDATE devices SET last_active_at = ? WHERE device_id = ?").run(at.toISOString(), deviceId);
}

export function listDevices(db: Db): Array<Device & { revoked_at: string | null }> {
  return db
    .prepare("SELECT device_id, name, scope, created_at, last_seen_at, revoked_at FROM devices ORDER BY created_at")
    .all() as Array<Device & { revoked_at: string | null }>;
}

export function revokeDevice(db: Db, idOrName: string): number {
  const r = db
    .prepare("UPDATE devices SET revoked_at = ? WHERE (device_id = ? OR name = ?) AND revoked_at IS NULL")
    .run(new Date().toISOString(), idOrName, idOrName);
  return Number(r.changes);
}

export function bearer(header: string | undefined): string | undefined {
  const m = header?.match(/^Bearer\s+(.+)$/i);
  return m?.[1];
}
