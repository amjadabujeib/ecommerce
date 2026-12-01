# Requirement 5 — Scalability and Load Distribution

Damascus University, Internet Applications project, 2026. English summary of
`DOC-20261117-WA0018(2).pptx` and the Requirement 5 evaluation checklist supplied
with the project review.

Deck SHA-256 `5257f6301d34e550a0bcb955152ffc9bd93e4c7721c7a6e6d131cdc32cba55c1`.

| Slides | Course expectations |
| --- | --- |
| 1–3 | Run the same system on multiple application instances concurrently without a visible change for users. |
| 4–5 | Scale horizontally with one load balancer, such as Nginx, and three app instances. PostgreSQL, Redis, RabbitMQ, and inventory are shared services. Three workers read from the same queue. |
| 6 | Choose and justify a routing strategy. Consider round robin, least connections, and IP hashing. Explain the downside of always sending a client to the same instance. |
| 7 | Each queue delivery is assigned to one worker. If one worker stops, the other two continue. Explain how duplicate order confirmations are avoided. |
| 8 | When one app instance stops, the balancer sends traffic to the remaining two and the system keeps serving users. |
| 9 | Exercise the project with three instances. Look for state stored in a single instance’s memory, files, or disk. Find what breaks, fix it, and explain the cause. |
| 10 | Show 500 requests distributed across all three instances, continued service when one is stopped, and each issue before and after the fix. |
| 11 | Closing slide. |

The separate evaluation checklist gives 500 requests as an example of a load
demonstration. The lecture specifies 500, which the project uses. The number
describes the request count. The project selects the concurrency and reports
each instance’s actual share.
