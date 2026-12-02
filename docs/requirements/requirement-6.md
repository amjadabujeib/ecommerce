# Requirement 6 — Monitoring and Observability

Damascus University, Internet Applications project, 2026.
English summary of `DOC-20261125-WA0036.pptx` and the separate Requirement 6
evaluation sheet.

Deck SHA-256 `0614bf9aa970065341ccb866da571ac05d5bd54393d3d48bdddf7dce317592d9`.

| Slides | Course expectations |
| --- | --- |
| 1–3 | Add monitoring and fault tracing to the scaled system. |
| 4–5 | Prometheus collects metrics from the application and RabbitMQ. One Grafana dashboard shows request counts per replica, response time using p95, server errors, and queue size. |
| 6 | Provide at least two alerts covering queue buildup and rising errors. Choose and justify their thresholds. |
| 7–8 | Emit structured JSON logs. Carry one correlation ID from the initial request through the application, the inventory gRPC call, RabbitMQ, and the worker. |
| 9 | Keep passwords, tokens, and service secrets out of logs. |
| 10 | Show the dashboard under load, an alert firing after a service stops, and the full path of a single request using one ID. |
| 11 | Closing slide. |

The evaluation sheet repeats the dashboard, alerts, structured logs, and
privacy requirements. Threshold values and the demo workload are project
choices.
