#!/usr/bin/env bash
# Deploy or update the hub, Hermes and ntfy on the VPS (after deploy/setup.sh).
# Run on the box as the login user, from anywhere:
#
#   ssh afar 'bash ~/somewhere-afar/deploy/deploy.sh'
#
# First run only, from the laptop, send the one secret the box can't make itself:
#   grep '^OPENROUTER_API_KEY=' .env | ssh afar 'umask 077; cat >> ~/somewhere-afar/.env'
# and the pet sprites (optional; without them the app draws a stand-in):
#   scp -r <CharacterForge pet dir>/. afar:afar-data/pet-set/
#
# Re-runnable. Each run: pulls the repo, installs, builds the app, fills in any missing
# settings in .env, (re)starts the hub, Hermes and ntfy, connects Hermes to the hub's
# MCP tools once, publishes HTTPS over the tailnet, and installs the nightly backup.
set -euo pipefail

REPO=$(cd "$(dirname "$0")/.." && pwd)
DATA=${AFAR_DATA:-$HOME/afar-data}
ENVF=$REPO/.env
MODEL=${HERMES_MODEL:-deepseek/deepseek-v4.1-flash-1214}
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
cd "$REPO"

step() { printf '\n== %s\n' "$*"; }
setting() { grep -E "^$1=" "$ENVF" 2>/dev/null | tail -1 | cut -d= -f2-; }
ensure() { [[ -n $(setting "$1") ]] || echo "$1=$2" >> "$ENVF"; }
compose() { docker compose -f deploy/compose.yaml --env-file "$ENVF" "$@"; }

step "1. code"
[[ ${1:-} == --no-pull ]] || git pull --ff-only -q   # --no-pull: try local changes copied over
pnpm install --frozen-lockfile --silent
pnpm client build > /dev/null
git log --oneline -1

step "2. settings ($ENVF)"
umask 077
touch "$ENVF"
[[ -n $(setting OPENROUTER_API_KEY) ]] || { echo "OPENROUTER_API_KEY missing from .env; see the header of this script" >&2; exit 1; }
SITE=$(tailscale status --json | jq -r '.Self.DNSName | rtrimstr(".")')
[[ -n $SITE && $SITE != null ]] || { echo "Tailscale isn't up" >&2; exit 1; }
ensure AFAR_DATA "$DATA"
ensure HUB_HOST 127.0.0.1
ensure HUB_PORT 8700
ensure HUB_DB "$DATA/hub.db"
ensure PET_SET_DIR "$DATA/pet-set"
ensure HERMES_URL http://127.0.0.1:8642
ensure HERMES_API_KEY "$(openssl rand -hex 24)"
ensure NTFY_URL http://127.0.0.1:2586
ensure NTFY_TOPIC "cherry-$(openssl rand -hex 8)"
ensure NTFY_PUBLIC_URL "https://$SITE:8443"
ensure APP_URL "https://$SITE"
ensure NOTIFY_CLICK_URL "https://$SITE/"
ensure MCP_URL "http://127.0.0.1:$(setting HUB_PORT)/mcp"
# Digests also go to WeChat once Hermes's weixin plugin is logged in with a home channel
# (`docker exec -it afar-hermes-1 hermes gateway setup`, then rerun this). No LLM: `hermes send`.
if sudo grep -qsE '^WEIXIN_HOME_CHANNEL=.+' "$DATA/hermes/.env"; then
  ensure WECHAT_SEND_CMD "docker exec -i afar-hermes-1 hermes send --to weixin -f -"
fi
umask 022
mkdir -p "$DATA"/{hermes,ntfy,pet-set,backups}
grep -oE '^[A-Z_]+' "$ENVF" | tr '\n' ' '; echo

step "3. hub service"
sudo tee /etc/systemd/system/afar-hub.service > /dev/null <<EOF
[Unit]
Description=Somewhere Afar hub
After=network-online.target docker.service
Wants=network-online.target

[Service]
User=$USER
WorkingDirectory=$REPO
Environment=COREPACK_ENABLE_DOWNLOAD_PROMPT=0
ExecStart=/usr/bin/pnpm hub start
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable afar-hub -q
sudo systemctl restart afar-hub
port=$(setting HUB_PORT)
for _ in $(seq 30); do curl -fs "http://127.0.0.1:$port/health" > /dev/null && break; sleep 1; done
curl -fsS "http://127.0.0.1:$port/health"; echo

step "4. Hermes + ntfy"
compose pull -q
compose up -d
cfg=$DATA/hermes/config.yaml
for _ in $(seq 60); do sudo test -s "$cfg" && break; sleep 2; done
sudo test -s "$cfg" || { echo "Hermes didn't write $cfg; check: docker compose -f deploy/compose.yaml logs hermes" >&2; exit 1; }
changed=
if [[ $(compose exec -T hermes hermes config get model.default 2>/dev/null | tr -d '"[:space:]') != "$MODEL" ]]; then
  compose exec -T hermes hermes config set model.provider openrouter > /dev/null
  compose exec -T hermes hermes config set model.base_url https://openrouter.ai/api/v1 > /dev/null
  compose exec -T hermes hermes config set model.default "$MODEL" > /dev/null
  changed=1
fi
if ! sudo grep -qE '^mcp_servers:' "$cfg"; then
  # A new agent token for this Hermes; the block goes at the end of its config.
  block=$(pnpm --silent hub device add hermes --agent | sed -n '/^mcp_servers:/,$p')
  [[ -n $block ]] || { echo "couldn't make the agent token" >&2; exit 1; }
  printf '\n%s\n' "$block" | sudo tee -a "$cfg" > /dev/null
  changed=1
fi
[[ -n $changed ]] && compose restart hermes > /dev/null
for _ in $(seq 60); do curl -fs http://127.0.0.1:8642/health > /dev/null && break; sleep 2; done
echo "hermes: $(curl -fs http://127.0.0.1:8642/health > /dev/null && echo up || echo 'not answering yet')"
echo "ntfy:   $(curl -fs http://127.0.0.1:2586/v1/health)"
compose exec -T hermes hermes mcp test cherry 2>&1 | grep -E '✓|✗|rror' || true

step "5. HTTPS on the tailnet"
sudo tailscale serve --bg --https=443 "http://127.0.0.1:$port" > /dev/null
sudo tailscale serve --bg --https=8443 http://127.0.0.1:2586 > /dev/null
sudo tailscale serve status

step "6. nightly backup"
sudo tee /etc/systemd/system/afar-backup.service > /dev/null <<EOF
[Unit]
Description=Back up the hub database and Hermes's data

[Service]
Type=oneshot
ExecStart=/bin/bash $REPO/deploy/backup.sh $DATA
EOF
sudo tee /etc/systemd/system/afar-backup.timer > /dev/null <<'EOF'
[Unit]
Description=Nightly backup of Somewhere Afar

[Timer]
OnCalendar=*-*-* 03:30:00 Europe/London
Persistent=true
RandomizedDelaySec=10m

[Install]
WantedBy=timers.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now afar-backup.timer -q
systemctl list-timers afar-backup.timer --no-pager | sed -n '1,2p'

step "done"
echo "App:  https://$SITE   (connect a device: pnpm hub device add <name>)"
echo "Push: subscribe the ntfy app to topic $(setting NTFY_TOPIC) on server https://$SITE:8443"
