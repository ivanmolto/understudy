#!/usr/bin/env bash
# T7: install a systemd timer on the GCP VM that presses "Pull the plug" on understudy.show every 40 minutes, so the
# stage builds a real takeover history. It calls the site's public route (no secret on this side: the site holds the
# kill secret, resolves the on-stage member from ENS and applies its cooldown), exactly like a visitor's press.
# Install: sudo bash pull-timer.sh   Pause (e.g. while recording the video): sudo systemctl stop understudy-pull.timer
# Resume: sudo systemctl start understudy-pull.timer   Remove: sudo systemctl disable --now understudy-pull.timer
set -euo pipefail
cat > /etc/systemd/system/understudy-pull.service <<'EOF'
[Unit]
Description=Understudy: press "Pull the plug" on understudy.show
[Service]
Type=oneshot
ExecStart=/usr/bin/curl -sS --max-time 30 -X POST https://www.understudy.show/api/pull-the-plug
EOF
cat > /etc/systemd/system/understudy-pull.timer <<'EOF'
[Unit]
Description=Understudy: scheduled kill every 40 min
[Timer]
OnActiveSec=40min
OnUnitActiveSec=40min
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now understudy-pull.timer
systemctl list-timers understudy-pull.timer --no-pager
