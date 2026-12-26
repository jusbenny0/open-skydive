#!/bin/sh
# One execution per namespace. Never reuse an inherited display or fall back to it.
# Usage:
#   sh tools/isolated-workflow/run.sh [scenario]                 (defaults to agenda)
#   sh tools/isolated-workflow/run.sh <agenda|quotes> [scenario]
set -eu
cd "$(dirname "$0")/../.."
if [ "$(uname -s)" != Linux ] || [ "$(uname -m)" != x86_64 ] || [ "$(id -u)" = 0 ]; then
  echo "Use a non-root Linux x64 session" >&2
  exit 1
fi
for dep in node bwrap timeout Xvfb xauth; do
  command -v "$dep" >/dev/null || { echo "Missing $dep" >&2; exit 1; }
done
workflow=${WORKFLOW:-agenda}
if [ "${1:-}" = "agenda" ] || [ "${1:-}" = "quotes" ]; then
  workflow=$1
  shift
fi
scenario=${1:-normal}
node=$(command -v node)
xvfb=$(command -v Xvfb)
electron=${ELECTRON_OVERRIDE_DIST_PATH:-node_modules/electron/dist}
test -x "$electron/electron" || { echo "Install the locked Electron distribution first" >&2; exit 1; }
exec timeout -k 3s 45s bwrap --unshare-all --unshare-net --unshare-pid --new-session --die-with-parent --clearenv \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --ro-bind /etc/fonts /etc/fonts --ro-bind /etc/ld.so.cache /etc/ld.so.cache \
  --proc /proc --dev /dev --tmpfs /dev/shm --tmpfs /tmp \
  --ro-bind "$node" /runtime/node --ro-bind "$xvfb" /runtime/Xvfb \
  --ro-bind "$electron" /runtime/electron \
  --ro-bind package.json /app/package.json --ro-bind src /app/src --ro-bind ui /app/ui \
  --ro-bind desktop /app/desktop --ro-bind assets /app/assets \
  --ro-bind node_modules/playwright-core /app/node_modules/playwright-core \
  --ro-bind node_modules/koffi /app/node_modules/koffi \
  --ro-bind node_modules/@koromix/koffi-linux-x64 /app/node_modules/@koromix/koffi-linux-x64 \
  --ro-bind tools/workflow-form.mjs /app/tools/workflow-form.mjs \
  --ro-bind tools/voice-download.mjs /app/tools/voice-download.mjs \
  --ro-bind tools/launch-practice.mjs /app/tools/launch-practice.mjs \
  --ro-bind tools/fixtures/schedule.html /app/tools/fixtures/schedule.html \
  --ro-bind tools/fixtures/studio.html /app/tools/fixtures/studio.html \
  --ro-bind tools/fixtures/studio.js /app/tools/fixtures/studio.js \
  --ro-bind tools/fixtures/quotes.html /app/tools/fixtures/quotes.html \
  --ro-bind tools/fixtures/decision.html /app/tools/fixtures/decision.html \
  --ro-bind tools/fixtures/decision.js /app/tools/fixtures/decision.js \
  --ro-bind tools/isolated-workflow/display.mjs /app/tools/isolated-workflow/display.mjs \
  --ro-bind tools/isolated-workflow/agenda.mjs /app/tools/isolated-workflow/agenda.mjs \
  --ro-bind tools/isolated-workflow/quotes.mjs /app/tools/isolated-workflow/quotes.mjs \
  --setenv PATH /runtime:/usr/bin --setenv HOME /tmp/home --setenv LANG C.UTF-8 \
  --remount-ro / --chdir /app -- /bin/sh -ec '
    mkdir -m 700 "$HOME"
    mkdir -m 1777 /tmp/.X11-unix
    exec node "tools/isolated-workflow/$1.mjs" "$2"
  ' isolated "$workflow" "$scenario"
