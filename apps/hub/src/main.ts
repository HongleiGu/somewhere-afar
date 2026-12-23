import type { FastifyInstance } from "fastify";
import { config } from "./config.ts";
import { openDb } from "./db.ts";
import { HermesClient } from "./hermes.ts";
import { Scheduler } from "./scheduler.ts";
import { SCHEDULES } from "./schedules.ts";
import { buildServer } from "./server.ts";
import { Store } from "./store.ts";

const db = openDb(config.dbPath);
const store = new Store(db);
const brain = config.hermesKey ? new HermesClient(config.hermesUrl, config.hermesKey) : null;

let server: FastifyInstance | undefined;
const scheduler = new Scheduler(store, brain, SCHEDULES, {
  log: (msg, extra) => server?.log.info(extra ?? {}, msg),
});
server = await buildServer(store, { logger: config.logger, scheduler });

await server.listen({ host: config.host, port: config.port });
server.log.info({ db: config.dbPath, seq: store.lastSeq(), brain: brain ? config.hermesUrl : "none" }, "hub ready");
if (!brain) server.log.warn("HERMES_API_KEY not set: scheduled jobs will fail and notify");
await scheduler.start();

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await scheduler.stop();
    await server?.close();
    db.close();
    process.exit(0);
  });
}
