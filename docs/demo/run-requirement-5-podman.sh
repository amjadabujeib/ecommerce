#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
export PROJECT="novacart-r5-demo-$$"
export CONTAINER_ENGINE=podman DISPOSABLE_CONFIRM=requirement-5
export APP_BIND_ADDRESS=127.0.0.1 APP_PORT="${APP_PORT:-18095}"
export RABBITMQ_MANAGEMENT_PORT="${RABBITMQ_MANAGEMENT_PORT:-15695}"
export APP_URL="http://127.0.0.1:$APP_PORT" ADMIN_EMAIL=admin@example.com
export ADMIN_PASSWORD="R5DisposableOnly123!"
export RABBITMQ_PASSWORD="r5-disposable-broker-$$" REVERB_APP_SECRET="r5-disposable-reverb-$$"

compose() {
    podman compose --env-file /dev/null -p "$PROJECT" \
        -f docker-compose.yml -f docker-compose.performance.yml -f docker-compose.realtime.yml \
        -f docker-compose.scale.yml -f docs/demo/requirement-5.compose.yml "$@"
}

if [[ -n $(podman ps -aq --filter "label=com.docker.compose.project=$PROJECT") ]] ||
   [[ -n $(podman volume ls -q --filter "label=com.docker.compose.project=$PROJECT") ]]; then
    echo "Expected a new disposable Compose project ($PROJECT)." >&2
    exit 1
fi
cleanup() {
    local status=$?
    compose down -v || status=1
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# podman-compose can translate transitive dependencies into Podman --requires
# entries. A completed one-shot then blocks unrelated services from restarting.
# Create the Compose stack without those runtime edges and honor the gates here.
compose up -d --no-start --no-deps --no-build --pull never

start() {
    local names=() service
    for service in "$@"; do names+=("${PROJECT}_${service}_1"); done
    podman start "${names[@]}"
}
healthy() {
    local service
    for service in "$@"; do timeout 90 podman wait --condition healthy "${PROJECT}_${service}_1"; done
}
completed() {
    local result
    result=$(timeout 90 podman wait "${PROJECT}_${1}_1")
    if [[ $result != 0 ]]; then
        podman logs "${PROJECT}_${1}_1" >&2
        return 1
    fi
}

start db inventory-db redis rabbitmq smtp
healthy db inventory-db redis rabbitmq
start inventory replication-setup
completed replication-setup
start db-replica
healthy db-replica inventory
start app-init
completed app-init
start app app-2 app-3
healthy app app-2 app-3
start web reverb messaging-setup scheduler
completed messaging-setup
healthy reverb
start event-relay realtime-worker mail-worker mail-worker-2 mail-worker-3
node docs/demo/verify-requirement-5.mjs
