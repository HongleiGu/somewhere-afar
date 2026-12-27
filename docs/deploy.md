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

## Update

```sh
git push                                            # from the laptop
ssh afar 'bash ~/somewhere-afar/deploy/deploy.sh'    # pulls, installs, builds, restarts
```

A run that changes nothing is safe. The agent token and the model are only set once.
To try changes before pushing, copy the changed files over and run with `--no-pull`.

## WeChat

Hermes's official `weixin` plugin connects a WeChat bot through Tencent's iLink Bot API. You
chat with it in a WeChat DM. Each digest is also copied there, word for word: the hub runs
`hermes send --to weixin`, so no LLM is involved.

1. `ssh -t afar 'docker exec -it afar-hermes-1 hermes gateway setup'`. Pick **Weixin**, scan
   the QR code with WeChat, set DMs to **pairing** and groups to **disabled**, and make your
   DM the home channel. Then `docker restart afar-hermes-1`.
2. Message the bot. It replies with a code. Approve it:
   `ssh afar 'docker exec afar-hermes-1 hermes pairing approve weixin <code>'`.
3. Run `deploy.sh` again. It sees the home channel and sets `WECHAT_SEND_CMD`.

- **It needs you to message it now and then.** iLink only lets the bot send while the chat's
  session token is fresh, and that only refreshes when *you* message the bot. If a send fails,
  the hub retries 4 times, 10 minutes apart. Then it leaves a quiet note in Cherry's bubble.
  The digest is still in the app and on ntfy, so WeChat is only ever a copy.
- **WeChat chats stay in Hermes.** They don't appear in the app's threads. Todos you change
  there still sync, because the bot uses the hub's tools.
- **The digest text goes through Tencent.** It's papers and ideas, nothing private. Don't
  copy anything else this way without deciding that again.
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
