# Events and department delivery

The services exchange events through the durable RabbitMQ topic exchange
`parikshahub.events`. The routing key is the exact event `type`. Payment
callbacks and vendor deliveries use HTTP. See [the HTTP API](openapi.yaml) for
their request and response contracts.

## Envelope

The relay publishes a UTF-8 JSON body with five fields.

```json
{
  "version": 1,
  "id": "45c0b115-6d7d-4f47-ad61-3ed28974ab02",
  "type": "key.submitted",
  "payload": {"examId": "demo-exam", "version": 2},
  "correlationId": "demo-trace"
}
```

`emit` generates a new UUID for each outbox row. `correlationId` traces related
work and may come from an HTTP request or a parent event. Consumers run their
handlers with the event's correlation ID in scope. The relay sets AMQP
`contentType` to `application/json` and copies the event ID, correlation ID,
and type into AMQP properties. Its `runtime-publication-id` header identifies
a single publish attempt for matching broker returns.

The consumer checks for valid JSON, a nonempty string `id`, string `type`
and `correlationId` fields, and a present `payload` property. It also checks
the type against the queue's configured handler types. Payload validation
depends on the handler.

## Routes and payloads

All payloads below are JSON objects. Exam and candidate IDs are strings. Dates
of birth use `YYYY-MM-DD`, timestamps are date-time strings, and shifts are
integers from 1 to 3.

| Routing key                   | Producer and trigger                                                                                                                                               | Payload                                                                                                                                                  | Queue and handler                                                                                                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `application.eligible`        | Applications, when an application is created with a waiver or the first accepted paid observation transitions a pending fee intent to paid                         | `examId`, `candidateId`, `appliedAt`, `preferences` (three district strings), `accessible` and `scribe` (booleans), `dob`, `photoKey` (object-store key) | `exam.allocation` records the eligible applicant. An existing applicant is tolerated. New eligibility after the allocation snapshot freezes raises a handler error.                                                    |
| `admissions.closed`           | Applications commits the final roster count                                                                                                                        | `examId`, `eligibleCount`                                                                                                                                | `exam.allocation` records the count. Allocation requires the matching eligibility projection.                                                                                                                          |
| `allocation.requested`        | Examinations API, when the initial request freezes the roster and seat inventory, or when an operator replaces inventory after a shortage to retry the same roster | `examId`                                                                                                                                                 | `exam.allocation` runs allocation on the frozen snapshot. It records a shortage or writes assignments and emits one `seat.allocated` per assignment.                                                                   |
| `allocation.replay.requested` | Examinations API, when a repeat request supplies the frozen expected roster size                                                                                   | `examId`                                                                                                                                                 | `exam.allocation` runs a queued snapshot or checks a finished snapshot against its stored digest or shortage and increments its replay count. A successful check of a finished run emits no further seat events.       |
| `allocation.completed`        | Examinations allocation worker, after the committed assignment set is prepared                                                                                     | `examId`, `count` (expected roster size)                                                                                                                 | `result-eligibility` gates attendance freeze on the complete projection.                                                                                                                                               |
| `seat.allocated`              | Examinations allocation worker, once per assignment in a successful run                                                                                            | `examId`, `candidateId`, `shift`, `dob`, `centre` (string), `number` (positive seat number)                                                              | `exam.cards` builds the admit card. `result-eligibility` records or confirms the roster entry used for results. Each queue gets its own copy.                                                                          |
| `attendance.frozen`           | Results API, on a successful attendance manifest submission, including a matching repeat before publication                                                        | `examId`                                                                                                                                                 | `result-scoring` attempts scoring for the exam.                                                                                                                                                                        |
| `scan.submitted`              | Results API, when an open upload with all bytes transitions to queued or a queued upload is explicitly completed again                                             | `examId`, `uploadId` (UUID)                                                                                                                              | `result-ingestion` ingests the stored upload by ID. It checks chunks and batch contents, then records accepted sheets and any conflicts or marks the batch rejected. A recorded batch rejection completes the handler. |
| `scans.accepted`              | Results ingestion worker, when an upload is accepted                                                                                                               | `examId`, `uploadId` (UUID)                                                                                                                              | `result-scoring` attempts scoring for the exam. Acceptance can coexist with recorded sheet conflicts, which block scoring.                                                                                             |
| `key.submitted`               | Results API, when a new immutable answer key is inserted                                                                                                           | `examId`, `version` (positive integer)                                                                                                                   | `result-scoring` checks the exam's pending versions in ascending order. It scores once the roster is frozen, all expected sheets are present, and no conflicts exist.                                                  |
| `scores.ready`                | Results scoring worker, once per newly scored key                                                                                                                  | `examId`, `version`, `count` (number of marks rows)                                                                                                      | The `result-timeline` consumer records an operator-visible timeline entry.                                                                                                                                             |
| `publication.scheduled`       | Results API, on creation of a publication for a complete final snapshot                                                                                            | `examId`, `version`, `at` (scheduled instant)                                                                                                            | The `result-timeline` consumer records an operator-visible timeline entry. The results API uses the stored publication and clock directly to determine visibility.                                                     |

The outbox relay declares the queues and bindings from `QUEUE_BINDINGS` when
it opens its broker channel. Workers also declare their own bindings when they
connect. Compose predeclares `application.eligible`, `admissions.closed`, `allocation.requested` and `allocation.replay.requested` on `exam.allocation`. The two card worker replicas
share `exam.cards`. The results API process starts the `result-eligibility`
consumer before serving HTTP. Each queue has its own durable
`<queue>.dead` queue, declared by the consumer.

## Delivery and retry

1. The producer inserts an outbox row in the same PostgreSQL transaction as the
   corresponding state change. The relay polls every 250 ms after each pass and
   processes up to 32 due rows per pass, ordered by next attempt time, creation
   time, and ID. It locks rows with `FOR UPDATE SKIP LOCKED`.
2. Publication uses a confirm channel with mandatory, persistent messages and a
   10-second confirmation timeout. The relay sets `published_at` after a
   successful confirmation. A failed publish, including a broker return for
   an unroutable message, schedules retries after 500 ms, 1 s, 2 s, 4 s, 8 s,
   16 s, and then 30 s with no attempt limit. Both result timeline events have durable queue bindings.
3. Each consumer uses manual acknowledgments and a prefetch of eight. It locks
   an inbox row keyed by queue and event ID. A processed row causes a duplicate
   delivery on that queue to be acknowledged without rerunning the handler.
   On success, the handler's database writes, any downstream outbox rows, and
   the inbox's processed timestamp commit before acknowledgment.
4. On a handler exception, the consumer rolls back to a savepoint and commits
   the failure count and next attempt time. It keeps the delivery unacknowledged
   while waiting. There are five handler attempts total, with 500 ms, 1 s, 2 s,
   and 4 s between them. After the fifth failure, it publishes the original
   body to `<queue>.dead` through the default exchange, marks the inbox row
   processed, and acknowledges the original after confirmation and commit.
   Malformed envelopes and unexpected types go directly to the dead queue
   after a confirmed publish, without an inbox entry.
5. Consumers reopen broker connections after a one-second delay when their
   loop ends. Broker redelivery can resume from the durable inbox retry state.
   A lost publish confirmation or an interruption between broker publication
   and the database commit can produce duplicate messages, including copies
   in a dead queue. The runtime has no automatic dead-queue replay. The HTTP
   allocation replay operates on a frozen business snapshot.

## Version fields

The envelope includes schema `version: 1`. Consumers accept the previous unversioned shape as version 1 and dead-letter unsupported versions. Routing keys stay independent of version.
The runtime dispatches on `type`. In `key.submitted`, `scores.ready`, and
`publication.scheduled`, `payload.version` is the exam's answer-key version.
Versions start at 1, increase consecutively, and are immutable. A final key
closes the sequence, and publication pins a scored final version. Scoring
uses the database's pending versions when it receives a trigger and records
`population-zscore-v1/key-<version>` in the result's
`normalisationVersion` field.

## Department verification

The department simulator listens on port 4205 in Compose. It accepts
`POST /deliveries` with a JSON object containing `id`, `recipient`, and
`revision`. Both strings must be 1 to 160 characters, `revision` must be a
positive integer, and the payload schema rejects extra fields. The revision
is caller-supplied and is part of the receipt payload. There is no revision
sequence check or RabbitMQ subscription.

The department route computes HMAC-SHA256 with `DEPARTMENT_SECRET` over the
UTF-8 bytes of JavaScript `JSON.stringify(req.body)`, after the shared JSON
parser reads the incoming body and before payload validation. Compose startup
loads the secret from `/keys/department`. The caller supplies the hex digest
in `x-department-signature`. The simulator decodes the header as hex, checks
the decoded length, and compares bytes with `timingSafeEqual`. A missing or
nonmatching signature returns `401 {"error":"Invalid signature"}`.

For example, a JavaScript caller can sign the same serialized string it sends.

```js
import { createHmac } from 'node:crypto';

const body = JSON.stringify({ id: 'delivery-1', recipient: 'exam-office', revision: 2 });
const signature = createHmac('sha256', process.env.DEPARTMENT_SECRET)
  .update(body)
  .digest('hex');

const response = await fetch('http://localhost:4205/deliveries', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-department-signature': signature,
  },
  body,
});
```

An online simulator returns `202 { "id": "delivery-1" }` for a new receipt
or an identical parsed payload with the same ID. Changing the recipient or
revision for an existing ID returns 409. The configured offline fault returns
503 before receipt lookup. An operator bearer token is required to read
`GET /deliveries/{id}` and configure `PUT /faults`. Receipt reads return
`pending` until the visibility delay expires, then `delivered` for department
receipts. The simulator implements no sender-side retry process.

For admit-card QR verification, the PDF points to the examinations service's
public `GET /verify/{token}` on `PUBLIC_EXAMS_URL`. It returns
`{"valid":true}` only for a UUID linked to an assignment whose card object is
recorded. Unknown, malformed, and pending tokens return `{"valid":false}`.
The response uses `Cache-Control: no-store`.
