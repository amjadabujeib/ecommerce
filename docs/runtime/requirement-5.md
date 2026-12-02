# Requirement 5 demo

Use three app instances behind Nginx and three mail workers consuming
`novacart.mail.v1`. The [evaluation checklist and slides](../requirements/requirement-5.md)
also require continuity after stopping an app and before-and-after evidence for
scaling issues.

## Run on Podman

The command below creates a disposable Compose project, binds web and RabbitMQ
management to loopback, uses local SMTP, and removes its containers and volumes
on exit. It uses cached images and an installed Node and k6. Build or tag the
app, web, and inventory images into the names below first if they are missing.
For a rehearsal, choose a different `APP_PORT` and
`RABBITMQ_MANAGEMENT_PORT` if the defaults 18095 and 15695 are in use.

```fish
bash docs/demo/run-requirement-5-podman.sh
```

With the base images and dependency layers already cached, these commands build
the demo images locally. The app tag is specific to the demo, so it leaves
other NovaCart stacks' image references alone.

```fish
set -x R5_CORE_IMAGE localhost/novacart-r5-demo-core:local
podman build --pull=never --network=none --target app -t $R5_CORE_IMAGE ./laravel-app
podman build --pull=never --network=none --target web -t localhost/novacart-r5-demo-web:local ./laravel-app
podman build --pull=never --network=none --build-context proto=./proto -t localhost/novacart-r5-demo-inventory:local ./nodejs-inventory
bash docs/demo/run-requirement-5-podman.sh
```

The normal scaled deployment layers the base, performance, real-time, and scale
Compose files, in that order. The demo adds [a fixture overlay](../demo/requirement-5.compose.yml).
For Podman Compose 1.6.0 the demo launcher explicitly waits for dependency
readiness after creating containers. This avoids Podman treating an already
successful one-shot as a container that has to stay running.

## Walk through the output

1. **Distribution.** k6 sends 500 requests with 20 VUs and counts the
   `X-Served-By` responses from each app. It requires HTTP 200 on all requests
   and traffic on each replica. The shop route reaches Laravel without
   consuming the shared API rate limit.
2. **State.** The verifier checks the same JWT and product state on every app,
   then verifies that Nginx returns the exact uploaded bytes. It checks checkout,
   order visibility, JWT logout, and the shared login rate limit.
3. **Workers.** RabbitMQ shows three consumers on one queue. The verifier
   matches order IDs, worker success records, and messages accepted by the
   local SMTP server. It kills a worker while the SMTP fixture is holding a
   delivery before acceptance. The other two workers process new orders and
   recover the interrupted order after its real 90-second lease expires.
   The killed worker is restored after the test.
4. **Failover.** k6 starts steady traffic and the verifier waits to see all
   three apps serving requests. It stops `app-2` and confirms that both
   survivors keep serving, with zero failed requests. The verifier sends
   an authenticated admin status change immediately after the stop and
   checks delivery to the owner over WebSocket. After restart, k6 confirms
   the restored replica serves requests again.
5. **Lost responses.** A disposable FastCGI fixture records that PHP received
   each request and terminates the first handler before returning a response.
   GET is retried and returns 200. PUT and DELETE return the JSON 502
   response and each reaches PHP once. A gateway failure before Nginx
   sends any FastCGI bytes lets Nginx select another peer once with the
   original method and body.
6. **Before and after.** Explain the failures and corresponding results in the
   [verification report](../verification/requirement-5.md).

`least_conn` prefers the replica with the fewest active connections. Slow work
keeps a connection occupied longer, so new requests can go to a less busy app.
IP affinity can concentrate many users behind one NAT address on one app.
All replicas share signing keys and security cache, and uploads live on a
shared volume, so requests can safely go to any healthy replica.

RabbitMQ assigns a delivery to a single available consumer. A shared
PostgreSQL delivery ledger prevents independent workers from sending the same
successfully recorded event again. An in-flight redelivery waits in a durable
RabbitMQ delay queue while another worker still owns its lease. If SMTP accepts a message and the worker
dies before recording that acceptance, redelivery can still produce a
duplicate. The demo uses a local SMTP server and checks observed acceptance
counts by order ID.
