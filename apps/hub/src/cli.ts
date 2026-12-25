// Device management:  pnpm hub device add <name> [--agent] | list | revoke <id-or-name>
import { config } from "./config.ts";
import { openDb } from "./db.ts";
import { addDevice, listDevices, revokeDevice } from "./devices.ts";

const [, , group, cmd, arg, flag] = process.argv;
const db = openDb(config.dbPath);

if (group !== "device") usage();
switch (cmd) {
  case "add": {
    if (!arg) usage();
    if (flag === "--agent") {
      // The brain's token: only valid on /mcp. Hermes runs in Docker, so it reaches the hub's host.
      const { device, token } = addDevice(db, arg, "agent");
      const url = process.env.MCP_URL ?? `http://host.docker.internal:${config.port}/mcp`;
      console.log(`agent ${device.name} (${device.device_id}): may use /mcp only`);
      console.log("add this to Hermes's config.yaml (keep the token private), then restart Hermes:\n");
      console.log(`mcp_servers:\n  cherry:\n    url: ${url}\n    headers:\n      Authorization: "Bearer ${token}"`);
      break;
    }
    const { device, token } = addDevice(db, arg);
    console.log(`device ${device.name} (${device.device_id})`);
    console.log(`token (shown once, store it in the client):\n${token}`);
    // The fragment never reaches the server, so the token isn't logged anywhere by opening this.
    const app = process.env.APP_URL ?? `http://${config.host === "0.0.0.0" ? "127.0.0.1" : config.host}:${config.port}`;
    console.log(`or open this on the device to connect it (keep it private, like the token):\n${app}/#/connect/${token}`);
    break;
  }
  case "list":
    console.table(listDevices(db));
    break;
  case "revoke": {
    if (!arg) usage();
    const n = revokeDevice(db, arg);
    console.log(n ? `revoked ${n} device(s)` : "no matching active device");
    break;
  }
  default:
    usage();
}
db.close();

function usage(): never {
  console.error("usage: device add <name> [--agent] | device list | device revoke <id-or-name>");
  process.exit(2);
}
