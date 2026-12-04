# Requirement 6 demo

The [evaluation checklist](../requirements/requirement-6.md) asks for a
Grafana dashboard under load, an alert firing after a service stops, and one
request followed end to end using a correlation ID.

## Run the evaluation

From the repository root, with the pinned Prometheus and Grafana images and
the application images already cached, run:

```fish
env R6_PAUSE=1 GRAFANA_ADMIN_PASSWORD='choose-a-local-demo-password' bash docs/demo/run-requirement-5-podman.sh --observability
```

Sign in to [the local Grafana dashboard](http://127.0.0.1:13006/d/novacart-overview)
as `admin` with that password. [Prometheus alert state](http://127.0.0.1:19096/alerts)
is also available while the demo runs. Omit `R6_PAUSE=1` for an unattended
verification. The launcher binds to loopback, uses local SMTP, and removes
the isolated project's containers and volumes when it exits. Use fresh port
values in `APP_PORT`, `GRAFANA_PORT`, `PROMETHEUS_PORT`, and
`RABBITMQ_MANAGEMENT_PORT` when running multiple local stacks.

The launcher reuses the Requirement 5 topology and k6 workload. It expects
builds from the current source tagged `novacart-r6-demo-*`. With the base
images and dependency layers already cached, build them with:

```fish
podman build --pull=never --network=none --target app -t localhost/novacart-r6-demo-core:local ./laravel-app
podman build --pull=never --network=none --target web -t localhost/novacart-r6-demo-web:local ./laravel-app
podman build --pull=never --network=none --build-context proto=./proto -t localhost/novacart-r6-demo-inventory:local ./nodejs-inventory
```

The [observability overlay](../../docker-compose.observability.yml) pins
Prometheus 3.13.5 and Grafana 12.3.8 by digest. Their combined Linux amd64
image download is about 376 MiB. The monitoring overlay goes after the base,
performance, real-time, and scale overlays for a regular deployment.

## Present the demo

1. **Dashboard under load.** Open Grafana at the first prompt and continue to
   start k6. The dashboard refreshes every five seconds. The panels show
   per-replica request counts over the previous minute, p95 Laravel request-handling time,
   client-facing 5xx rate, and RabbitMQ queue depth. Scrape health
   distinguishes an unavailable target from a target serving zero traffic.
2. **Trace one checkout.** Copy the correlation ID printed by the verifier.
   The trace shows Laravel HTTP 201, the outbound `Reserve` call, the
   inventory service handling that call, confirmed RabbitMQ publication, and
   the mail worker acknowledging processing. The order and event IDs join the
   publication and delivery records. Application logs retain their original
   event names and ordinary structured context.
3. **Queue alert.** The verifier stops all mail consumers while RabbitMQ and
   both HTTP and real-time delivery stay available. Four disposable orders
   accumulate and the queue rule fires. Observe Grafana at the prompt, then
   continue to restart the consumers and drain the queue.
4. **Error alert.** The verifier stops the three PHP-FPM replicas and
   keeps Nginx running. It sends API requests, matches the resulting gateway
   errors to the Nginx counter, and waits for the 5xx rule to fire. Continue
   to restart PHP-FPM. The verifier waits for both the replica scrape
   targets and public reads from all three replicas before checking checkout.

## Alert thresholds

`NovaCartQueueBacklog` fires after at least three ready messages remain on a
main delivery queue for 15 seconds. The demo has three mail workers, so three
waiting events sustained over several scrapes indicate an accumulating queue.
The queue-depth panel includes ready plus unacknowledged messages and also
shows retry, lease and dead-letter queues.

`NovaCartHighServerErrorRate` fires when at least 10% of client-facing
responses in the last minute are 5xx, with at least three errors and a 15-second hold.
The minimum count shields the demo from one isolated failure on a quiet
stack. Prometheus evaluates both rules and exposes their state in Grafana.
The runtime does not configure an external notification destination.

## Data handling

Laravel creates a new UUID and returns it in `X-Correlation-ID`. Inventory
receives it as gRPC metadata. The outbox persists it in the existing event
payload, so message publication, retry and delivery retain it after the origin
request ends. Old queue messages keep working and use their event ID as the
worker's correlation ID. The original checkout ID also follows scheduled
compensation into the inventory release. A failed worker operation records the
stage, normalized handler, exception class, order ID, event ID and correlation
ID. A confirmed transfer keeps the source generation and the generation
published to the destination.

PHP-FPM sends the response before updating request totals and latency buckets.
If the metrics file is locked, the collector skips that sample and records
`http.metrics_unavailable`.

Laravel masks sensitive fields in both context and extra metadata, including
nested values. For example, an authorization header becomes `[REDACTED]`
while a content-type header stays visible. It also masks recognizable
credential values embedded in text. Log callers should pass diagnostic
values as structured fields and avoid logging raw input or exception
messages. Framework exception records retain the exception class. Nginx
emits a separate JSON record with status, duration and the upstream
correlation ID. Metrics expose only replica, status class and
fixed latency buckets, plus RabbitMQ queue names. Per-replica request counts
and latency measure Laravel. The 5xx panel and alert use the final responses
counted at Nginx, including gateway failures.
An internal scrape path exposes the status classes stored in Nginx shared
memory. The observability overlay loads the njs module bundled with the web
image. Counter values reset when the Nginx container is replaced.
