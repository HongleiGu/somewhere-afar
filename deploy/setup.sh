#!/usr/bin/env bash
# One-time (re-runnable) setup of the VPS that hosts the hub, Hermes and ntfy.
# Tested target: Ubuntu 26.04 on Tencent Cloud Lighthouse (Singapore), amd64.
#
#   scp deploy/setup.sh afar:            # from the laptop
#   ssh afar sudo bash setup.sh          # first run: prints a Tailscale login link
#   ssh afar sudo bash setup.sh --close-public-ssh   # once `ssh` over the tailnet works
#
# Optional: TS_AUTHKEY=tskey-... (a one-off auth key from the Tailscale admin) instead of the link.
#
# What it does (each step skips itself when already done):
#   1. base packages, unattended security upgrades
#   2. SSH: keys only, no root login (refuses if the login user has no authorized key)
#   3. firewall (ufw): deny incoming except SSH, Tailscale's UDP port and the tailnet itself
#   4. Docker Engine + the Compose plugin, from Docker's apt repo
#   5. Tailscale, joined as "afar". No exit node, no subnet routes.
#   6. Node 22 (NodeSource) + pnpm via corepack, for the hub
# --close-public-ssh: drop the public SSH rule, so SSH works over the tailnet only.
set -euo pipefail

[[ $EUID -eq 0 ]] || { echo "run with sudo" >&2; exit 1; }
USER_NAME=${SUDO_USER:-ubuntu}
HOSTNAME_TS=${TS_HOSTNAME:-afar}
. /etc/os-release
CODENAME=$VERSION_CODENAME
ARCH=$(dpkg --print-architecture)
export DEBIAN_FRONTEND=noninteractive

step() { printf '\n== %s\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }

if [[ ${1:-} == --close-public-ssh ]]; then
  step "closing public SSH"
  ip=$(tailscale ip -4 2>/dev/null || true)
  [[ -n $ip ]] || { echo "Tailscale isn't up; not closing SSH" >&2; exit 1; }
  ufw allow in on tailscale0 >/dev/null
  ufw delete allow OpenSSH >/dev/null 2>&1 || true
  ufw status verbose
  echo "SSH now only over the tailnet: ssh $USER_NAME@$ip (or ssh $USER_NAME@$HOSTNAME_TS)."
  echo "Also remove port 22 from the Lighthouse firewall in the Tencent console."
  exit 0
fi

step "1. base packages"
apt-get update -q
apt-get install -yq ca-certificates curl gnupg git sqlite3 ufw unattended-upgrades jq
systemctl enable --now unattended-upgrades >/dev/null

step "2. SSH: keys only"
auth="/home/$USER_NAME/.ssh/authorized_keys"
if ! grep -qE '^(ssh-ed25519|ssh-rsa|ecdsa-)' "$auth" 2>/dev/null; then
  echo "no key in $auth; leaving password login on so you aren't locked out" >&2
else
  # 00- sorts before cloud-init's 50-cloud-init.conf; sshd takes the first value it reads.
  cat > /etc/ssh/sshd_config.d/00-afar.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
EOF
  sshd -t
  systemctl restart ssh
  sshd -T | grep -E '^(passwordauthentication|permitrootlogin) '
fi

step "3. firewall"
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow in on tailscale0 >/dev/null        # everything from the tailnet
ufw allow 41641/udp >/dev/null               # Tailscale direct connections (fewer relayed hops)
if ! ufw status | grep -q 'Status: active' || ufw status | grep -q OpenSSH; then
  ufw allow OpenSSH >/dev/null                # kept until --close-public-ssh
fi
ufw --force enable >/dev/null
ufw status | sed -n '1,20p'
# Note: Docker's published ports bypass ufw. Publish on 127.0.0.1 or the tailnet IP only.

step "4. Docker + Compose"
if ! have docker; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$ARCH signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $CODENAME stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -q
  apt-get install -yq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
# Keep container logs from filling the disk.
if [[ ! -f /etc/docker/daemon.json ]]; then
  echo '{"log-driver":"json-file","log-opts":{"max-size":"10m","max-file":"3"}}' > /etc/docker/daemon.json
  systemctl restart docker
fi
systemctl enable --now docker >/dev/null
usermod -aG docker "$USER_NAME"
docker --version; docker compose version

step "5. Tailscale"
if ! have tailscale; then
  curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/$CODENAME.noarmor.gpg" -o /usr/share/keyrings/tailscale-archive-keyring.gpg
  curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/$CODENAME.tailscale-keyring.list" -o /etc/apt/sources.list.d/tailscale.list
  apt-get update -q
  apt-get install -yq tailscale
fi
systemctl enable --now tailscaled >/dev/null
if ! tailscale status >/dev/null 2>&1; then
  echo "Joining the tailnet as \"$HOSTNAME_TS\". If no auth key is set, open the link below to approve."
  tailscale up --hostname="$HOSTNAME_TS" ${TS_AUTHKEY:+--auth-key="$TS_AUTHKEY"}
fi
echo "tailnet IP: $(tailscale ip -4)"

step "6. Node 22 + pnpm"
if ! have node || [[ $(node -p 'process.versions.node.split(".")[0]') != 22 ]]; then
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  apt-get update -q
  apt-get install -yq nodejs
fi
corepack enable
node --version

step "done"
echo "Next: check 'ssh $USER_NAME@$HOSTNAME_TS' works over the tailnet, then run with --close-public-ssh."
