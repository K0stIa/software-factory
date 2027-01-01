#!/bin/sh
# Install the GitHub Actions self-hosted runner for K0stIa/software-factory on minis
# as a systemd --user service under the current user. No sudo, no Docker.
# The registration token comes from gh and is never printed.
# Safe to rerun: an installed runner is kept, an already registered runner is not registered again,
# and the service is only restarted when its unit file changed or it is not running.
set -eu

REPO="K0stIa/software-factory"
RUNNER_DIR="$HOME/actions-runner"
RUNNER_VER="2.339.1"
UNIT_NAME="gh-actions-runner-sf.service"
UNIT="$HOME/.config/systemd/user/$UNIT_NAME"

mkdir -p "$RUNNER_DIR"
cd "$RUNNER_DIR"

if [ ! -x ./run.sh ]; then
  curl -fsSL "https://github.com/actions/runner/releases/download/v$RUNNER_VER/actions-runner-linux-x64-$RUNNER_VER.tar.gz" -o runner.tar.gz
  tar xzf runner.tar.gz
  rm -f runner.tar.gz
fi

if [ -f .runner ]; then
  echo "runner already registered in $RUNNER_DIR"
else
  token=$(gh api -X POST "repos/$REPO/actions/runners/registration-token" --jq .token)
  [ -n "$token" ] || { echo "install-minis-runner: gh returned no registration token" >&2; exit 1; }
  ./config.sh --unattended --replace \
    --url "https://github.com/$REPO" \
    --token "$token" \
    --name "minis-sf" \
    --labels "self-hosted,minis" >/dev/null
  unset token
  echo "runner registered as minis-sf"
fi

mkdir -p "$HOME/.config/systemd/user"
new_unit=$(mktemp)
cat > "$new_unit" <<UNIT_EOF
[Unit]
Description=GitHub Actions Runner (K0stIa/software-factory)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$RUNNER_DIR
ExecStart=$RUNNER_DIR/run.sh
Restart=always
RestartSec=5
Environment=PATH=$HOME/.local/bin:$HOME/.local/go/bin:/usr/local/bin:/usr/bin:/bin

[Install]
WantedBy=default.target
UNIT_EOF

changed=0
if ! cmp -s "$new_unit" "$UNIT"; then
  mv "$new_unit" "$UNIT"
  changed=1
else
  rm -f "$new_unit"
fi

systemctl --user daemon-reload
systemctl --user enable "$UNIT_NAME" >/dev/null 2>&1
if [ "$changed" -eq 1 ]; then
  systemctl --user restart "$UNIT_NAME"
else
  systemctl --user start "$UNIT_NAME"
fi
systemctl --user --no-pager status "$UNIT_NAME"
