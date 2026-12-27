#!/data/data/com.termux/files/usr/bin/bash
# install-boot.sh — make Beast Assist come back by itself after a reboot or crash.
#
#   bash install-boot.sh            install / refresh autostart
#   bash install-boot.sh --remove   take it out again
#
# Requires the Termux:Boot app (F-Droid). Open it once after installing so
# Android registers the boot hook, then reboot to confirm.

set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BOOT_DIR="$HOME/.termux/boot"
HOOK="$BOOT_DIR/offline-ai"

say() { printf '%s==>%s %s\n' $'\033[1;36m' $'\033[0m' "$*"; }
warn() { printf '%swarn%s %s\n' $'\033[1;33m' $'\033[0m' "$*"; }

if [ "${1:-}" = "--remove" ]; then
  rm -f "$HOOK" && say "removed $HOOK"
  exit 0
fi

chmod +x "$HERE/start-all.sh" "$HERE/stop-all.sh" "$HERE/status.sh" 2>/dev/null
mkdir -p "$BOOT_DIR"

cat > "$HOOK" <<EOF
#!/data/data/com.termux/files/usr/bin/sh
# Installed by offline-runtime/install-boot.sh on $(date '+%Y-%m-%d')
# Boot does not give us a terminal, so log everything and detach.
mkdir -p "$HERE/logs"
echo "[\$(date '+%Y-%m-%d %H:%M:%S')] boot hook fired" >> "$HERE/logs/runtime.log"

termux-wake-lock 2>/dev/null || true

# Wait for storage/network to settle - the model load is I/O heavy.
for i in 1 2 3 4 5 6 7 8 9 10; do
  [ -f "\$HOME/models/model.gguf" ] \&\& break
  sleep 3
done

cd "$HERE" || exit 1
setsid nohup bash "$HERE/start-all.sh" --daemon >> "$HERE/logs/boot.log" 2>&1 &
EOF

chmod +x "$HOOK"

say "installed: $HOOK"
echo
echo "  Verify it:   reboot, wait ~30-60s, then run  bash $HERE/status.sh"
echo "  Or test now: bash $HOOK   (runs the hook exactly as boot would)"
echo
if [ ! -d "$HOME/.termux/boot" ]; then
  warn "Termux:Boot not installed? Get it from F-Droid and open it once."
fi
warn "Android will still kill background work if Termux is battery-optimised:"
echo "        Settings → Apps → Termux → Battery → Unrestricted"
