# Requirement 5 verification

**2026-12-01.** The evaluation demo passed on a fresh, disposable Podman
deployment with PostgreSQL primary and standby, Redis, real gRPC inventory,
RabbitMQ, Nginx, Reverb, three app replicas, and three mail workers. Node.js
26.13.1 drives the feature and broker checks. k6 2.3.0 drives the load and
records the serving instance. Podman 6.2.1 and podman-compose 1.6.0 ran cached
images. The verification used a local SMTP server and a protocol WebSocket
client. [Course checklist and slides](../requirements/requirement-5.md)

## Live results

| Check | Result |
| --- | --- |
| 500-request distribution | **500 HTTP 200** with 168 / 167 / 165 responses from app-1 / app-2 / app-3. k6 used 20 VUs and reported p95 of 139.25 ms. |
| App continuity | All 421 requests in the k6 failover phase succeeded, with zero dropped iterations. After Podman confirmed app-2 had stopped, k6 recorded **206 / 0 / 207** successful responses. While it was down, an authenticated admin completed an order, the owner received the WebSocket event, and an authenticated read returned the completed status. |
| App recovery | After app-2 restarted, **48 HTTP 200** split 17 / 13 / 18 across the three replicas. |
| Worker distribution | RabbitMQ reported three consumers on `novacart.mail.v1`. Each processed three of nine distinct orders. SMTP accepted one message for each order and each order had one attributed successful delivery record. |
| Worker continuity | RabbitMQ reported two consumers with mail-worker-2 stopped. Each remaining worker processed three new orders, with one SMTP acceptance per order. The worker returned and the consumer count reached three again. |
| Shared state | The same JWT, cart contents, catalog data, and created order were visible across all three replicas. The app returned the performance ETag on each replica, Redis held the catalog detail entry, and Nginx returned the exact uploaded bytes. Revoked JWT returned 401 on all replicas. Six bad logins across the pool were allowed and the seventh returned 429. |
| Real-time features | An already connected admin socket received the new order. The owner socket received the completed status during app-2 downtime. |
| Proxy error compatibility | Single-upstream Nginx configuration passed `nginx -t`. With PHP-FPM unavailable, GET and POST still returned the JSON 502 envelope and `Retry-After: 5`. |
| Regression and cleanup | Module architecture guard passed. All **156 Laravel tests and 736 assertions** passed with failure on warnings and notices. Compose removed the demo project and its volumes after the run. |

## Before and after for the evaluation

| Issue and cause | Before | After |
| --- | --- | --- |
| Replica-local configuration | Rendering `78738b5` with its documented files showed no Redis service. Adding the performance file enabled catalog caching and standby reads only on app-1. A supplied JWT override reached only app-2 and app-3. | The four production layers supply identical feature flags and key overrides to all three apps. The live test read the Redis entry and verified authentication and revocation on every app. |
| Mail configuration and proof | Rendering the old branch with a transport override changed workers 2 and 3 only. The old demo submitted a generated unallowlisted recipient and counted retries as activity. It stopped all workers at once and did not verify SMTP acceptance. | The same SMTP and allowlist settings apply to all workers. The demo joins the fixture order IDs, accepted emails, and successful worker records while all three run and while one is stopped. |
| Malformed message redelivery | In the disposable stack, running the original consumer twice against one malformed envelope caused two errors and two new dead letters. The original message remained ready because the consumer tried to process the invalid event before it acknowledged it. | The corrected consumer produced exactly one quarantine copy. It acknowledges the malformed source once and emits success attribution only for a newly processed valid message. |
| App failover during a DNS change | The initial live check returned 502 for an authenticated order read after app-2 stopped. Nginx logged a timeout to the former address followed by `no live upstreams` while the surviving apps were serving. The least-connections peer selection can reject a retry after the DNS-managed peer set changes. | Nginx suppresses a peer after the first connection failure and makes a fresh peer selection at most once for a proxy-generated 502 on a safe front-controller read. The live repeat passed all k6 requests and the authenticated order read. [Nginx peer selection source](https://raw.githubusercontent.com/nginx/nginx/master/src/http/modules/ngx_http_upstream_least_conn_module.c) |
| Podman startup | Direct `podman compose up` left some services in Created state. Podman refused to start dependents because its generated transitive dependencies included a one-shot that had already exited successfully. | The demo launcher creates the same services without Podman's native runtime dependency edges and waits for each health or successful completion gate in order. All services needed by the demo became ready. |

## Reproduce

Follow the [runtime guide](../runtime/requirement-5.md). The measured load uses
the public Laravel shop route and retains the production API rate limits. The
verification exercises the authenticated API separately. Counts and timings
describe this local run. Mail acceptance was measured at the local SMTP
fixture. The external Gmail inbox check and visible two-browser check are
recorded in [Requirement 4 live verification](2026-11-18-requirement-4-live.md).

## Final review follow-up

| Issue | Before | After |
| --- | --- | --- |
| A lost FastCGI response can replay a mutation | The disposable fixture wrote its dispatch counter and killed the PHP worker before it sent headers. Original Nginx reached PHP twice for the same PUT. A real absolute stock update can overwrite a reservation made between those dispatches. | The original Nginx retry policy is retained for GET and HEAD. The write policy makes one PHP-FPM dispatch, and a lost response returns the existing JSON 502. The fixture checks the dispatch count for PUT, DELETE, and GET. |
| A lost worker leaves a delivery lease | The regression test against the previous ledger threw on the active lease. With surviving workers, repeatedly closing consumer connections can exhaust the quorum queue's delivery limit before the lease ends. | A surviving worker confirms a durable handoff to the handler's `.lease` queue and acknowledges the old delivery. The event returns with the same generation after the normal 90-second delay. The demo holds a real SMTP delivery, kills its worker, and checks delivery and queue state while that worker stays down. |

The full live rerun recorded 500 HTTP 200 responses split **170 / 167 / 163**
across the app replicas. It recorded 416 successful requests during the
confirmed app outage, an authenticated order status change and WebSocket
event during that outage, and traffic returning to the restarted replica.
Both surviving mail workers each delivered three fresh orders while their
peer was down. They also recovered the interrupted order exactly once after
the full lease delay, and the dead-letter count stayed unchanged.

The module architecture guard and **157 Laravel tests with 742 assertions**
passed. Live SMTP interrupted the message before provider acceptance. A crash
after provider acceptance and before updating the ledger can still produce a
duplicate.

## Write failover before dispatch

A disposable FastCGI fixture selected a closed port first with a healthy
PHP-FPM backup. The previous configuration returned HTTP 502 on the first
PUT. The updated configuration selected the backup and returned HTTP 200.
The PHP fixture received the original PUT method and exact request body.

In the full rerun, all 500 load requests succeeded, split **178 / 162 / 160**.
The verifier sent the authenticated status update immediately after stopping
one replica, and the owner received the WebSocket update. Both survivors
served 413 k6 requests during the confirmed outage. The interrupted mail
delivery recovered while its original worker stayed down.

After PHP received a request and lost its response, PUT and DELETE still
returned HTTP 502 with one dispatch each. GET returned HTTP 200 with two
dispatches.
