#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
observability=false
case "${1:-}" in
    --observability) observability=true ;;
    "") ;;
    *) echo "Use --observability for the Requirement 6 demo." >&2; exit 2 ;;
esac

export PROJECT="novacart-r5-demo-$$"
export CONTAINER_ENGINE=podman DISPOSABLE_CONFIRM=requirement-5
export APP_BIND_ADDRESS=127.0.0.1 APP_PORT="${APP_PORT:-18095}"
export RABBITMQ_MANAGEMENT_PORT="${RABBITMQ_MANAGEMENT_PORT:-15695}"
export APP_URL="http://127.0.0.1:$APP_PORT" ADMIN_EMAIL=admin@example.com
export ADMIN_PASSWORD="R5DisposableOnly123!"
export RABBITMQ_PASSWORD="r5-disposable-broker-$$" REVERB_APP_SECRET="r5-disposable-reverb-$$"

overlays=()
if "$observability"; then
    export PROJECT="novacart-r6-demo-$$" DISPOSABLE_CONFIRM=requirement-6
    export GRAFANA_ADMIN_PASSWORD="${GRAFANA_ADMIN_PASSWORD:-GrafanaR6Disposable123!}"
    export GRAFANA_PORT="${GRAFANA_PORT:-13006}" PROMETHEUS_PORT="${PROMETHEUS_PORT:-19096}"
    export R5_CORE_IMAGE="${R5_CORE_IMAGE:-localhost/novacart-r6-demo-core:local}"
    export R5_WEB_IMAGE="${R5_WEB_IMAGE:-localhost/novacart-r6-demo-web:local}"
    export R5_INVENTORY_IMAGE="${R5_INVENTORY_IMAGE:-localhost/novacart-r6-demo-inventory:local}"
    overlays=(-f docker-compose.observability.yml)
fi

compose() {
    podman compose --env-file /dev/null -p "$PROJECT" \
        -f docker-compose.yml -f docker-compose.performance.yml -f docker-compose.realtime.yml \
        -f docker-compose.scale.yml "${overlays[@]}" -f docs/demo/requirement-5.compose.yml "$@"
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
if "$observability"; then
    start prometheus grafana
    node docs/demo/verify-requirement-6.mjs
else
    node docs/demo/verify-requirement-5.mjs
fi
