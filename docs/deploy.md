# Deploy: the VPS

The hub, Hermes and ntfy run on one VPS. It has no open public ports: you reach it only
over the tailnet.

| | |
|---|---|
| Box | Tencent Cloud Lighthouse, Singapore, 2 vCPU / 4 GB, Ubuntu 26.04 |
| Tailnet name | `afar` → `https://afar.tail8fecc3.ts.net` |
| SSH | `ssh afar` (key `~/.ssh/somewhere_afar`, over the tailnet only) |
| Code | `~/somewhere-afar` (a clone of this repo); settings in its `.env` (mode 600) |
| Data | `~/afar-data`: `hub.db`, `hermes/`, `ntfy/`, `pet-set/`, `backups/` |

Singapore was chosen because it's close enough to the UK (chat and sync don't need low latency),
it has good routes from mainland China, and the model providers serve it. Hong Kong may not be served.

## What runs

| | How | Listens on | Reached at |
|---|---|---|---|
| hub | systemd `afar-hub` (`pnpm hub start`) | 127.0.0.1:8700 | `https://afar.tail8fecc3.ts.net` |
| Hermes | Docker, `deploy/compose.yaml`, host network | 127.0.0.1:8642 | the hub only; it calls the hub's `/mcp` |
| ntfy | Docker, `deploy/compose.yaml` | 127.0.0.1:2586 | `https://afar.tail8fecc3.ts.net:8443` |
| backup | systemd timer `afar-backup`, 03:30 London | | `~/afar-data/backups` |

`tailscale serve` handles HTTPS: the certificate is real and it's visible on the tailnet only.
That HTTPS is what lets the app install, work offline and show toasts. ufw blocks everything
else, and Docker publishes only on 127.0.0.1, because Docker's ports bypass ufw.

## From scratch

1. Create the box: Ubuntu, your SSH key, default firewall.
2. Run `deploy/setup.sh`. It sets up keys-only SSH and ufw, installs Docker and Compose,
   Tailscale and Node 22 with pnpm, and joins the box to the tailnet. The header of the script
   says how to run it.
   Approve the login link it prints. Then, from the laptop, check that `ssh` works over the
   tailnet, and run it again with `--close-public-ssh`. Remove port 22 from the cloud firewall
   as well. In the Tailscale admin console, turn on *Disable key expiry* for the box.
3. `git clone` this repo into `~/somewhere-afar`. Send the one secret, and the pet sprites:
   ```sh
   grep '^OPENROUTER_API_KEY=' .env | ssh afar 'umask 077; cat >> ~/somewhere-afar/.env'
   scp -r ../CharacterForge/characters/cherry_chimera/default/sprites/pet/. afar:afar-data/pet-set/
   ```
4. Run `ssh afar 'bash ~/somewhere-afar/deploy/deploy.sh'`. It creates the rest of the
   settings, including a new `HERMES_API_KEY` and ntfy topic. It starts the hub as a service,
   then Hermes and ntfy, sets the model, and gives Hermes an agent token for the hub's tools.
   Then it publishes HTTPS and installs the backup.
5. Connect your devices:
   - **Laptop and phone:** `ssh afar 'cd somewhere-afar && pnpm hub device add <name>'` prints a
     connect link. Open it on that device, while the device is on the tailnet.
   - **Phone push:** in the ntfy app, add a subscription. Use server
     `https://afar.tail8fecc3.ts.net:8443` and the topic that `deploy.sh` printed (it's
     `NTFY_TOPIC` in the box's `.env`). Keep *instant delivery* on, since there's no Google
     push for a self-hosted server.

## Android

The phone uses two apps: the **ntfy** app for notifications and our **web app** for the rest.
[Decision 0002](decisions/0002-phone.md) explains why. You also need the **Tailscale** app,
since the hub is only on the tailnet.

1. **Tailscale:** sign in, then make it an always-on VPN: Android *Settings → Network →
   VPN → Tailscale → Always-on VPN*. The names differ a little between phone makers.
2. **Web app:** open the connect link from `pnpm hub device add <name>` in Chrome. Then,
   from Chrome's menu, choose **Install app** (or *Add to home screen*).
3. **ntfy:** subscribe as in step 5 of [From scratch](#from-scratch). Tapping a notification
   opens the push's click URL, which is the web app (it usually opens the installed app).
4. **Battery:** set both Tailscale and ntfy to *Unrestricted*: *Settings → Apps → <app> →
   Battery*. Phones from Xiaomi, Huawei, OPPO, vivo and others also have an *Auto-start* or
   *Background activity* switch. Turn it on for both, or Android will kill them and pushes
   will come late.

To check: lock the phone for 10 minutes, then run `ssh afar 'cd somewhere-afar && pnpm hub push-test'`.
The push should arrive at once.

## Update

```sh
git push                                            # from the laptop
ssh afar 'bash ~/somewhere-afar/deploy/deploy.sh'    # pulls, installs, builds, restarts
```

A run that changes nothing is safe. The agent token and the model are only set once.
To try changes before pushing, copy the changed files over and run with `--no-pull`.

## WeChat

Hermes's official `weixin` plugin connects a WeChat bot through Tencent's iLink Bot API. You
chat with it in a WeChat DM, and it can fetch digests for you (`list_digests`). Alerts come
from ntfy only: WeChat doesn't push digests.

1. `ssh -t afar 'docker exec -it afar-hermes-1 hermes gateway setup'`. Pick **Weixin**, scan
   the QR code with WeChat, set DMs to **pairing** and groups to **disabled**, and make your
   DM the home channel. Then `docker restart afar-hermes-1`.
2. Message the bot. It replies with a code. Approve it:
   `ssh afar 'docker exec afar-hermes-1 hermes pairing approve weixin <code>'`.
- **Why WeChat doesn't push.** An iLink bot can only answer. It may send for a short while
  after you last messaged it: Tencent documents no length, and users report 2 to 24 minutes.
  Hermes's plugin already retries without the token, and iLink refuses that too. Personal
  official accounts lost their sending APIs in 2025, and WeCom apps need an ICP-registered
  domain. So ntfy carries the alerts.
- **The digest copy is still in the hub, off.** `apps/hub/src/wechat.ts` sends each digest
  through any command that reads text on stdin. Set `WECHAT_SEND_CMD` (and
  `WECHAT_DIGESTS`) in the server's `.env` to try it, for example
  `docker exec -i afar-hermes-1 hermes send --to weixin -f -`. Expect it to fail unless you
  messaged the bot minutes before. A failure leaves one quiet note in Cherry's bubble.
- **WeChat chats stay in Hermes.** They don't appear in the app's threads. Todos you change
  there still sync, because the bot uses the hub's tools.
- **What you say there goes through Tencent,** and so does anything Cherry answers there,
  your todos included.
- **Groups stay disabled,** and DMs need pairing. Whoever can message the bot can use Cherry's
  tools and her terminal in the container. Open a group only by allowlist.

## Day to day

```sh
ssh afar 'journalctl -u afar-hub -f'                                    # hub log
ssh afar 'cd somewhere-afar && docker compose -f deploy/compose.yaml --env-file .env logs -f hermes'
ssh afar 'cd somewhere-afar && pnpm hub device list'                    # devices; revoke <name>
ssh afar 'sudo systemctl start afar-backup'                             # back up now
```

**Restore the hub:** `sudo systemctl stop afar-hub`, then copy a `backups/hub-*.db` over
`hub.db` and delete `hub.db-wal` and `hub.db-shm`. Then `sudo systemctl start afar-hub`. The
devices notice that `seq` went back and take a new snapshot.

## Rules

- **No exit node and no subnet routes.** The box links your own devices and nothing else. On a
  mainland-China Tencent account, using a server to get around the firewall breaks the terms of
  service.
- **The only secret that comes from the laptop is `OPENROUTER_API_KEY`.** Everything else is
  made on the box. Hermes gets only the OpenRouter key and its own API key. Its agent token works
  on `/mcp` only.
