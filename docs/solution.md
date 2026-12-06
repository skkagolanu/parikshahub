# Solution

The assessment MVP covers fee settlement, deterministic allocation, admit-card recovery, resumable scan intake and revised-key scoring. The candidate journey connects these into a scheduled publication. The five simulators run locally.

```mermaid
flowchart LR
  Web --> Applications
  Web --> Examinations
  Web --> Results
  Applications <--> Gateway[Payment gateway]
  Applications --> Broker[RabbitMQ]
  Examinations <--> Broker
  Broker --> Allocation
  Broker --> Cards
  Allocation --> EX[(Examinations DB)]
  Cards --> EX
  Examinations --> EX
  Applications --> AP[(Applications DB)]
  Hub[Scanning hub] --> Results
  Results <--> Broker
  Broker --> Ingestion
  Broker --> Scoring
  Ingestion --> RE[(Results DB)]
  Scoring --> RE
  Results --> RE
  Results --> Redis
  Applications --> Objects[RustFS]
  Cards --> Objects
  Results --> Objects
  Ingestion --> Objects
```

## Decisions

- **Fee settlement.** A fee intent belongs to one application and carries a stable gateway idempotency key. A response timeout leaves it pending. Only authenticated matching settlement evidence can move it to paid. Later failed observations cannot reverse a confirmed debit. Waivers create eligibility without requesting a debit. The operator closes admissions before allocating seats. New applications and debit starts are rejected during closure. Reconcile previously started debits and retry close until it returns the settled roster count.
- **Allocation.** Process district preference rounds and application times against physical seats. Preserve scarce accessible and scribe capacity by preferring the least specialised eligible seat. If preference rounds leave someone unmatched, deterministic augmenting paths can move an earlier assignment to produce a complete feasible allocation. Prefer a complete accessible placement over preserving every initial preference. Publish no assignments when the inventory cannot seat the roster. After a shortage, the operator can replace inventory and retry the same frozen roster. Successful assignments freeze the inventory.
- **Recovery.** Each service commits its outbox alongside domain changes. RabbitMQ publisher confirms and acknowledgement after the consumer transaction allow redelivery. Inbox keys and domain constraints prevent duplicate effects. Card jobs use one object key derived from the assignment token. A crash after writing it leaves a readable object for retry.
- **Scans.** The simulator renders 150 rows of four binary answer positions as PBM. The ingestion worker decodes the actual image. The API verifies each chunk and final manifest. The same sheet can appear in multiple deliveries. A different image for the same candidate is recorded as a conflict and blocks publication. Attendance freezes against the completed allocation projection and its expected count. Independent scan and scoring fixtures use an explicit external-roster import. A separate adjudication flow is expansion work.
- **Results.** A dropped question gives every candidate one mark. Score in integer quarter marks, normalise over the frozen cohort using population statistics, and use the overall mean for a shift with zero standard deviation. Sort by rounded normalised marks, fewer wrong answers, earlier birth date and stable candidate ID. Retain key versions, previous scores, question-level changes, source image hashes and normalisation version. A pointer makes a complete final result visible at the scheduled minute. Corrections after publication are a separate workflow.
- **Ownership.** Applications, Examinations and Results use isolated databases and runtime accounts on one local server. RabbitMQ supports explicit routing, retry and failure visibility, while Redis caches results by revision. Images and cards use private object storage. Simulator credentials are for local synthetic data.

## Scenario coverage

| #   | Scenario                           | Coverage                                                                                                |
| --- | ---------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 1   | Payment timeout and late duplicate | Automated live scenario                                                                                 |
| 2   | Deterministic allocation           | Automated live scenario                                                                                 |
| 3   | Centre cancellation                | Expansion                                                                                               |
| 4   | Card worker failure                | Automated live scenario                                                                                 |
| 5   | Priority photo regeneration        | Expansion                                                                                               |
| 6   | Concurrent card downloads          | Basic download and status available. Dedicated scenario pending                                         |
| 7   | Interrupted and duplicate scans    | Automated live scenario                                                                                 |
| 8   | Manual sheet review                | Expansion                                                                                               |
| 9   | Objection fees and refunds         | Expansion                                                                                               |
| 10  | Revised key and normalisation      | Automated live scenario                                                                                 |
| 11  | Scoring worker crash               | Consumer recovery available. Dedicated scenario pending                                                 |
| 12  | Peak publication and lookup        | Scheduled publication and scaled load test. Dedicated scenario pending                                  |
| 13  | Notification fallback              | Vendor simulation only                                                                                  |
| 14  | Published correction               | Expansion                                                                                               |
| 15  | Offline attendance                 | Expansion                                                                                               |
| 16  | Corrupt scan                       | Invalid batches are recorded. Alert workflow pending                                                    |
| 17  | Mixed event versions               | Versioned envelope with compatibility for the original unversioned shape. Mixed-version rollout pending |
| 18  | Merit reconstruction               | Historical inputs and marks retained. Reconstruction runner pending                                     |

## AI use and checks

Codex assisted with design, implementation, test fixtures, interface documentation and review. Verification uses TypeScript, Vite, live HTTP scenarios, fault injection and database or simulator evidence. The allocated roster, stored PDFs, scan hashes, marks and gateway debits are asserted independently of HTTP success status. A run from the public GitHub clone used empty volumes, then passed all five scenarios, the 16-test suite, the TypeScript check and the frontend build. A QR decoded from the demo PDF resolved to a valid card.
