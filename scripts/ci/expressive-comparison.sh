#!/usr/bin/env bash
# Quality runs the same measurement code and axe build against both revisions.
set -euo pipefail
root=$PWD
out="${RUNNER_TEMP:?Use an isolated temporary directory}/expressive"
mkdir "$out"
base="${BASE_SHA:-$(git rev-parse HEAD^)}"
[[ "$base" =~ ^[0-9a-f]{40}$ ]]
mkdir "$out/base"
git archive "$base" | tar -xf - -C "$out/base"
(cd "$out/base" && pnpm install --frozen-lockfile)

measure() (
  local source=$1 port=$2 name=$3
  shift 3
  cd "$source/apps/web"
  node node_modules/vite/bin/vite.js --host 127.0.0.1 --port "$port" --strictPort > "$out/$name.log" 2>&1 &
  local pid=$!
  trap 'kill "$pid" 2>/dev/null || true; wait "$pid" || true' EXIT
  local url="http://127.0.0.1:$port"
  for _ in {1..30}; do
    kill -0 "$pid" || { cat "$out/$name.log"; exit 1; }
    if curl -sf "$url/e2e.html" >/dev/null; then break; fi
    sleep 1
  done
  kill -0 "$pid" || { cat "$out/$name.log"; exit 1; }
  python "$root/apps/web/e2e/expressive.py" --url "$url" --out "$out/$name" \
    --axe "$root/node_modules/axe-core/axe.min.js" "$@"
)

measure "$out/base" 4195 before --baseline
measure "$root" 4196 after --before "$out/before"
