import { config } from "./config.ts";
import { openDb } from "./db.ts";
import { buildServer } from "./server.ts";
import { Store } from "./store.ts";

const db = openDb(config.dbPath);
const store = new Store(db);
const app = await buildServer(store, { logger: config.logger });

await app.listen({ host: config.host, port: config.port });
app.log.info({ db: config.dbPath, seq: store.lastSeq() }, "hub ready");

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await app.close();
    db.close();
    process.exit(0);
  });
}
