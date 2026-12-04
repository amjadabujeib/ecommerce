# Requirement 6 verification

**2026-12-01.** The isolated Podman evaluation used three Laravel replicas, PostgreSQL and
its inventory counterpart, Redis, RabbitMQ, local SMTP, Prometheus 3.13.5,
Grafana 12.3.8, and k6 2.3.0. App, web, and inventory images were built
from the branch with cached layers. Only the two monitoring images were
downloaded, about 376 MiB combined for Linux amd64.

| Evaluation check | Live evidence |
| --- | --- |
| Grafana during load | k6 issued 420 HTTP requests. All succeeded, split 140 / 141 / 139 across the three replicas. The provisioned Grafana datasource returned nonzero per-replica request counts and p95 values, and the dashboard rendered in Brave. |
| Queue backlog | The verifier stopped the three mail consumers and submitted four orders. Prometheus raised `NovaCartQueueBacklog` while the queue accumulated. Grafana returned a firing value of 1 for the queue alert. Restarting the consumers drained the queue. |
| Error rate | The verifier stopped inventory. Checkout returned 503 and Prometheus raised `NovaCartHighServerErrorRate`. Grafana returned nonzero 5xx metrics. Checkout returned 201 again after inventory restarted. |
| End-to-end trace | For correlation ID `dca10876-ed4b-4ec9-847a-297560d578ad`, the verifier matched the Laravel HTTP 201 log, the outbound reservation call, the inventory server handling it, confirmed RabbitMQ publication, and mail-worker success. The producer and worker logged the same order and event IDs. |
| Log privacy | Synthetic password, valid JWTs, invalid bearer value, client-supplied correlation header, query token, broker password, Grafana password, and signing-secret markers were absent from the inspected logs. No emergency log was created. Scrape ports were unpublished and the public shop did not expose metrics. |

The module architecture check and 160 Laravel tests passed with 753 assertions.
All 15 Node gRPC/PostgreSQL contract tests passed. `promtool` validated the
scrape configuration and both rules. Rule tests confirmed the queue hold
time and resolution, suppression of a lone 5xx response, and firing after
sustained errors.

An initial demo run failed on a hyphen in a fixture username. The valid test
fixture preserved the existing registration validation. A later trace smoke
test found that Laravel rejected the original Monolog processor type. The
processor now implements Monolog's interface, an application test resolves
the actual configured channel, and observability mode prevents an
unfiltered emergency log from being written.

See the [runtime guide](../runtime/requirement-6.md) for the live walkthrough.
The alert evidence is Prometheus rule state and Grafana visualization. The
demo uses local SMTP and a disposable dataset.

## Review fixes

The original 5xx rule and panel used Laravel counters, which stopped
reporting when PHP-FPM was unavailable. They now use a bounded counter of
final Nginx responses. Prometheus continues to scrape the edge independently
of the three app targets. The outage fixture matches the counter increase
to the exact number of gateway responses received and queries the Grafana
panel through its provisioned datasource. In the live rerun the counter
increased by exactly 20, all three PHP-FPM scrape targets were down, and
the edge target stayed up. The 5xx alert fired and checkout recovered after
PHP-FPM restarted. All 420 k6 requests succeeded before the fault checks.

The worker regression forced an SMTP 451 response. A correlated transfer
logged the normalized mail handler, the Symfony mail exception class, source
generation 0, and destination generation 1. After SMTP recovered, the
successful generation 1 record had the same event and correlation IDs.
The logging unit test also verifies that reconnect warnings retain a
normalized handler and exception class while arbitrary strings are dropped.

The module architecture guard and 161 Laravel tests passed with 756
assertions. Prometheus configuration and rule tests passed. Nginx accepted
the observability configuration with its bundled njs module.

## Recovery and failure-tracing regression checks

- The previous verifier reached three healthy PHP-FPM scrape targets and then
  received HTTP 502 on its first cart write. It now confirms successful public
  reads through Nginx from all three replicas before attempting checkout once.
- The disposable RabbitMQ fixture removed an empty retry queue while SMTP
  returned 451. The failed handoff logged the mail handler, transfer stage,
  order ID, event ID, correlation ID and exception class. After the test
  restored the queue and SMTP, the same event completed at generation 1.
- A disposable PostgreSQL fixture held a reservation of two units. Scheduled
  recovery restored both units and logged a successful gRPC Release with the
  original checkout ID in Laravel and inventory. Existing reservation rows
  can leave the new correlation column empty.
- A test held the HTTP metrics lock in another process. The collector skipped
  the contended sample and recorded the next sample after release. PHP-FPM
  runs collection after sending the response.

The module architecture guard and **163 Laravel tests with 767 assertions**
passed. Pint passed for the nine touched PHP files. Prometheus configuration
and rule tests passed.

The full rerun passed with **420** successful k6 requests split **140 / 141 /
139**. Grafana showed all three replicas and both alerts fired. The edge
counter matched all **22** outage responses. All three replicas served
public reads after restart and the subsequent checkout succeeded. No
synthetic credential marker appeared in the inspected logs.

## Post-evaluation log redaction

The Laravel processor now keeps ordinary log messages, route names, and
structured metadata. Tests format the filtered records as JSON and check that
new fields and safe nested values remain visible while synthetic passwords,
tokens, API keys, raw request bodies, and exception text stay out of the
output. Nested context and extra metadata both pass through the same filter.
The architecture guard and 164 Laravel tests passed locally.
