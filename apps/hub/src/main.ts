import { existsSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { Bus } from "./bus.ts";
import { Chat } from "./chat.ts";
import { config } from "./config.ts";
import { openDb } from "./db.ts";
import { HermesClient } from "./hermes.ts";
import { Notifier, NtfyPusher } from "./notifier.ts";
import { Reminders } from "./reminders.ts";
import { Scheduler } from "./scheduler.ts";
import { SCHEDULES } from "./schedules.ts";
import { buildServer } from "./server.ts";
import { Store } from "./store.ts";
import { commandSender, WeChatForwarder } from "./wechat.ts";

const db = openDb(config.dbPath);
const store = new Store(db);
const brain = config.hermesKey ? new HermesClient(config.hermesUrl, config.hermesKey) : null;

let server: FastifyInstance | undefined;
const scheduler = new Scheduler(store, brain, SCHEDULES, {
  log: (msg, extra) => server?.log.info(extra ?? {}, msg),
});
const pusher = config.ntfy.topic ? new NtfyPusher(config.ntfy.url, config.ntfy.topic, config.ntfy.token) : null;
const notifier = new Notifier(store, pusher, config.notify, {
  log: (msg, extra) => server?.log.info(extra ?? {}, msg),
});
const wechat = config.wechatSendCmd
  ? new WeChatForwarder(store, commandSender(config.wechatSendCmd), {
      hold: () => {
        const s = notifier.status();
        return s.quiet || s.focus;
      },
      ...(config.appUrl && { appUrl: config.appUrl }),
      kinds: config.wechatDigests,
      log: (msg, extra) => server?.log.info(extra ?? {}, msg),
    })
  : null;
// Todo reminders on the phone too: 5 min before a deadline and at it (the pet does the desktop).
const reminders = pusher
  ? new Reminders(store, pusher, {
      hold: () => {
        const s = notifier.status();
        return s.quiet || s.focus;
      },
      ...(config.notify.clickUrl && { clickUrl: config.notify.clickUrl }),
      log: (msg, extra) => server?.log.info(extra ?? {}, msg),
    })
  : null;
const bus = new Bus();
const chat = new Chat(store, brain, bus, {
  timezone: config.timezone,
  present: () => notifier.status().present,
  log: (msg, extra) => server?.log.info(extra ?? {}, msg),
});
server = await buildServer(store, {
  bus,
  mcp: { timezone: config.timezone, activeThread: () => chat.activeThread() },
  logger: config.logger,
  scheduler,
  notifier,
  clientDir: config.clientDir,
  petSetDir: config.petSetDir,
});

await server.listen({ host: config.host, port: config.port });
server.log.info({ db: config.dbPath, seq: store.lastSeq(), brain: brain ? config.hermesUrl : "none" }, "hub ready");
if (!brain) server.log.warn("HERMES_API_KEY not set: scheduled jobs will fail and notify");
const missing = (d: string | null) => !d || !existsSync(d);
if (missing(config.clientDir)) server.log.warn(`no client at ${config.clientDir ?? "(off)"}: pnpm --filter @afar/client build`);
if (missing(config.petSetDir)) server.log.warn(`no pet set at ${config.petSetDir ?? "(off)"}: set PET_SET_DIR (the app draws a stand-in)`);
server.log.info(`wechat digest copy: ${wechat ? `on (${config.wechatDigests.join(", ")})` : "off (set WECHAT_SEND_CMD)"}`);
if (!pusher) server.log.warn("NTFY_TOPIC not set: phone push is off (device toasts still work)");
await scheduler.start();
await notifier.start();
await wechat?.start();
await reminders?.start();
chat.start();

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await scheduler.stop();
    await notifier.stop();
    await wechat?.stop();
    await reminders?.stop();
    await chat.stop();
    await server?.close();
    db.close();
    process.exit(0);
  });
}
