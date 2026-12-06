# Operations

The assessment runs on one Linux host with Docker Compose. Only the frontend, API and simulator ports bind to loopback. PostgreSQL, Redis, RustFS and RabbitMQ are reachable from the Compose network. Back up the PostgreSQL, object storage and simulator volumes together when preserving a fixture. The Node base, database, broker, cache and object-store images are pinned by digest. The application image is built from the checkout and frozen dependency lockfile. Runtime signing keys are created on first start and stored in a named volume.

## Measured locally

The test host was a Ryzen 7 6800U with 13.33 GiB visible RAM. The local stack published an exam with 3,000 synthetic candidates across three shifts. The client ran in the Compose network and rotated authenticated lookups across all 3,000 IDs. Each stage used five seconds of closed-loop requests. The first stage started with a cold result cache, and later stages reused the same exam. No HTTP failures or incorrect candidate responses were observed.

| Concurrent clients | Requests | Requests/s |     p95 |
| -----------------: | -------: | ---------: | ------: |
|                  1 |    2,653 |        531 |  3.2 ms |
|                  8 |    9,649 |      1,929 |  6.5 ms |
|                 32 |   20,037 |      4,003 | 12.8 ms |
|                 96 |   24,860 |      4,965 | 30.8 ms |
|                192 |   24,087 |      4,787 | 55.1 ms |

The local result read path reached its throughput knee between 96 and 192 clients. An instrumented repeat on a second 3,000-candidate exam used eight-second stages. At 96 and 192 clients it reached 4,336 and 4,434 requests/s with p95 of 36.2 and 61.9 ms and zero errors. During active samples, the Results process used about 82–93% of one logical CPU, PostgreSQL used 86–119%, the load generator used 92–131%, and Redis used 3–5%. This identifies the Node and PostgreSQL request path and the colocated load generator as the main CPU consumers. A separate generator and component-level timings are needed to isolate the first limit.

The idle stack used roughly 1.6 GiB of container memory after the first run. In the repeat, the Results container reached 166 MiB and the load generator 472 MiB in sampled readings.

A separate 300-candidate card run used two workers and killed one after the object write. It verified 300 readable, unique cards and their QR checks. The interval between the first and last committed inbox rows was 5.02 seconds, about 60 cards/s over that interval. This excludes applicant setup and the runner's final downloads. The observed interval cannot establish the production throughput of a disk or distributed worker fleet.

```sh
docker compose run --rm -e EXAM_ID=scale3000 -e DEMO_SIZE=3000 runner node --import tsx tests/demo.ts
docker compose run --rm -e EXAM_ID=scale3000 runner pnpm load
docker compose run --rm -e ALLOCATION_FIXTURE_SIZE=300 runner pnpm scenario 4 --seed card-load
```

## Release and recovery

Two million result lookups in one hour average about 556 requests/s. For a production release, precompute the immutable snapshot, load-test bursts from separate generator machines, and separate lookup capacity from scoring capacity. The release-time pointer still requires a consistent read. Place published PDFs behind an authenticated delivery layer and move bulk card generation off the API hosts. Queue age and recovery time matter more than replica count. The stated SMS limit of 100/s permits only 180,000 attempts per 30 minutes. Reaching 900,000 candidates in that window requires more capacity or different channels.

Use `docker compose logs -f` and the `x-correlation-id` header to follow requests. Inspect broker queue depth and unacknowledged work with `docker compose exec broker rabbitmqctl list_queues name messages_ready messages_unacknowledged`. Alert on sustained queue age, nonempty dead-letter queues, unpublished outbox rows, scan conflicts, pending payments, publication lag and result latency. Check the gateway ledger and authenticated status before retrying a pending payment. Keep scoring and publication tied to the immutable key and roster. Repeat an upload completion request after the cause of an ingestion outage has recovered. An interrupted scan resumed from byte 600 after a Results API restart. A card downloaded before and after a RustFS restart had the same SHA-256 digest.

The assessment has ₹0 recurring hosting cost on the existing machine. Illustrative local electricity at 30 W average, 24 hours a day and ₹8/kWh is roughly ₹173/month. Actual assessment use is intermittent. A production quote requires measured PDF size, cache hit rate, peak traffic, retention and vendor pricing.

If allocation reports a shortage, inspect the unassigned candidate IDs and submit corrected inventory with the same inventory PUT. The worker retries against the original roster. A queued or successful allocation rejects subsequent inventory edits.
