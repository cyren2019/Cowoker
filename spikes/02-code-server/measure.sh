#!/usr/bin/env bash
set -euo pipefail

N="${1:-1}"
IMAGE="${CODE_SERVER_IMAGE:-codercom/code-server:4.149.1}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$ROOT/workspace"

mkdir -p "$WORK/rounds"

if ! command -v docker >/dev/null 2>&1; then
  echo "docker not found. Install Docker Desktop (WSL2 backend) or run this on a Linux host." >&2
  exit 2
fi

start_ms=$(date +%s%3N)
ids=()

for i in $(seq 1 "$N"); do
  port=$((18080 + i))
  name="cowoker-cs-$i"
  docker rm -f "$name" >/dev/null 2>&1 || true
  id=$(docker run -d --name "$name" \
    -p "$port:8080" \
    -e PASSWORD=spike \
    -v "$WORK:/home/coder/project" \
    -v "$WORK/rounds:/home/coder/project/.rounds:ro" \
    "$IMAGE" --auth password --disable-telemetry)
  ids+=("$id")
  echo "started $name on http://127.0.0.1:$port (id $id)"
done

for i in $(seq 1 "$N"); do
  port=$((18080 + i))
  ok=0
  for _attempt in $(seq 1 120); do
    if curl -fsS "http://127.0.0.1:$port/healthz" >/dev/null 2>&1; then
      ok=1
      break
    fi
    sleep 0.5
  done
  if [ "$ok" -ne 1 ]; then
    echo "instance $i did not become healthy" >&2
  fi
done

end_ms=$(date +%s%3N)
echo "all healthy in $((end_ms - start_ms)) ms"

docker stats --no-stream --format "table {{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}" "${ids[@]}"

printf 'ports:'
for i in $(seq 1 "$N"); do
  printf ' %s' "$((18080 + i))"
done
printf '\n'

if [ "${KEEP:-0}" = "1" ]; then
  echo "KEEP=1: containers left running. Clean up with:"
  echo "  docker rm -f ${ids[*]}"
else
  echo "stopping containers..."
  docker rm -f "${ids[@]}" >/dev/null 2>&1 || true
fi
