# ParikshaHub

A local examination platform for applications, fees, seat allocation, admit cards, scanning and versioned results.

[Walkthrough on Google Drive](https://drive.google.com/file/d/1F1fwVqjjUjWmwvazpFT3etsdf_ArpWHJ/view) · [Public MP4 download](https://github.com/skkagolanu/parikshahub/releases/download/assessment-mvp/ParikshaHub-reviewer-walkthrough.mp4)

## Run

Install Docker Engine with Compose and Buildx, then run from a fresh clone.

```sh
docker compose up --build -d
docker compose logs demo
```

Open http://localhost:5173. The seed publishes exam `demo` after completing the workflow over the running services. You can sign in while the seed runs and refresh the relevant panel.

| Role         | Account          | Local demo password |
| ------------ | ---------------- | ------------------- |
| Candidate    | `demo-candidate` | `exam-demo`         |
| Operator     | `operator`       | `board-demo`        |
| Scanning hub | `hub`            | `hub-demo`          |

The hub uses `POST http://localhost:4202/session` with its role and password. The API descriptions include addresses and request bodies. The stack uses synthetic records and binds host ports to loopback.

## Verify

```sh
docker compose run --rm runner
docker compose run --rm runner pnpm check
docker compose run --rm runner pnpm lint
docker compose run --rm runner pnpm format:check
docker compose run --rm runner pnpm scenario 1 --seed 2026
docker compose run --rm runner pnpm scenario 2 --seed 2026
docker compose run --rm runner pnpm scenario 4 --seed 2026
docker compose run --rm runner pnpm scenario 7 --seed 2026
docker compose run --rm runner pnpm scenario 10 --seed 2026
docker compose run --rm runner pnpm load
docker compose up -d --scale cards=3 cards
```

Each scenario creates an isolated exam. Scenario 4 sends SIGKILL after the selected worker writes the PDF and before it commits readiness. Compose restarts that worker while the other replica can continue. `docker compose down` stops the stack and preserves its named volumes.

## Documents

- [Solution and scenario coverage](docs/solution.md)
- [HTTP API](docs/openapi.yaml)
- [Events and queues](docs/events.md)
- [Operations and measured capacity](docs/operations.md)
- [Code index](docs/repository-index.md)
