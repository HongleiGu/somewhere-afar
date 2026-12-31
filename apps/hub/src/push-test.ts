// Send one test push with the .env settings, retrying a dropped connection:  pnpm hub push-test [message]
import { config } from "./config.ts";
import { APP_NAME, NtfyPusher } from "./notifier.ts";

const { url, topic, token } = config.ntfy;
if (!topic) {
  console.error("NTFY_TOPIC is not set in .env: push is off");
  process.exit(1);
}
const message = process.argv.slice(2).join(" ") || `Test push from your hub 🌸 (${new Date().toLocaleTimeString("en-GB")})`;
const pusher = new NtfyPusher(url, topic, token);

for (let attempt = 1; attempt <= 3; attempt++) {
  try {
    await pusher.send({ title: APP_NAME, message, urgent: false, ...(config.notify.clickUrl && { click: config.notify.clickUrl }) });
    console.log(`sent to ${url} (topic ${topic.slice(0, 7)}…): ${message}`);
    process.exit(0);
  } catch (e) {
    const cause = e instanceof Error && e.cause instanceof Error ? ` (${e.cause.message})` : "";
    console.error(`attempt ${attempt} failed: ${String(e)}${cause}`);
    if (attempt < 3) await new Promise((r) => setTimeout(r, 3000));
  }
}
process.exit(1);
