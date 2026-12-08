# Distributed Social Graph DB

A distributed database for a social network's friendship graph. Data is spread over four simulated WAN sites (Johannesburg, Frankfurt, Virginia, Singapore). It implements the core ideas of distributed database design:

- **Ch. 3 — Fragmentation and allocation:** minterm predicates, primary and derived horizontal fragmentation, correctness rules, cost-based placement, and replication with the all-beneficial-sites method.
- **Ch. 4 — Data localization:** global directory/catalog, localization program, static (phase 1) and run-time (phase 2) reduction.
- **Ch. 5 — Distributed query optimization:** five join strategies (ship-whole, broadcast semijoin, localized semijoin, Bloom-filter semijoin, aggregation push-down), a statistics-based cost model, and per-fragment plan choice for a bytes or response-time objective.
- **Operations:** site failure and failover, plus a live monitoring dashboard.

The workload is a *friends-of-friends* suggestion query ("people you may know", ranked by mutual friends). Every result is checked against a centralized reference implementation.

## Requirements

- Node.js 18 or newer (tested on 22)
- npm
- No other dependencies. The dashboard works offline and uses no external libraries.

## Setup

```bash
npm install
npm run build      # strict TypeScript → dist/
npm test           # 29 tests, about 15 s
```

## Commands

| Command | What it does |
|---|---|
| `npm test` | Builds and runs the full test suite (pass/fail per test, non-zero exit on failure) |
| `npm run demo` | Console walkthrough of Ch. 3–5 with a strategy comparison |
| `npm run monitor` | Starts the cluster and the dashboard at <http://127.0.0.1:7100> |
| `npm run experiments` | Runs the four report experiments → `results/` |
| `npm run site -- --id S1 --port 7101` | Runs one site as a standalone process |

### Demo and monitor options

Pass options after `--`, for example `npm run demo -- --users 50000 --batch 60 --no-delay`.

| Option | Default | Meaning |
|---|---|---|
| `--users N` | 20000 | Number of users to generate |
| `--seed N` | 42 | Random seed (same seed → identical data) |
| `--user ID` | auto | Seed user for the single-user query (demo) |
| `--batch N` | 40 | Seed users in the batch comparison (demo) |
| `--objective bytes\|time` | bytes | Optimizer objective |
| `--updates N` | 4 | Updates per user per period (drives replication) |
| `--spawn` | off | Run each site as its own OS process |
| `--no-delay` | off | Don't sleep for simulated WAN latency |
| `--port N` | 7100 | Monitor port (monitor only) |
| `--site-port N` | 7101 | Port of S1; S2–S4 use the next three (monitor only) |

## Sites and data

| Site | City | Holds (default design) |
|---|---|---|
| S1 | Johannesburg | AF (primary) |
| S2 | Frankfurt | EU (primary), AF (replica) |
| S3 | Virginia | NA (primary), SA (primary) — South America has no site of its own |
| S4 | Singapore | AS (primary) |

User ids encode the home region: `id = regionCode × 1,000,000 + n` (NA=1, SA=2, EU=3, AF=4, AS=5). For example, 4000720 is an African user.

## Project layout

```
src/
  model.ts             schema, regions, sites, region-encoded ids
  datagen.ts           seeded synthetic graph (heavy-tailed degrees, communities)
  fragmentation.ts     minterms, primary/derived fragmentation, correctness rules
  allocation.ts        latency model, workload, placement, all-beneficial-sites replication
  catalog.ts           global directory, statistics, replica selection, site status
  cluster.ts           design → start sites → bulk load → gather statistics
  coordinator.ts       reference oracle; distributed three-phase query, batching, failover
  bloom.ts             Bloom filter
  compare.ts           run every strategy and check against the reference
  report.ts            console tables
  demo.ts              console demo (npm run demo)
  experiments.ts       report experiments (npm run experiments)
  site/server.ts       site HTTP server: /health /stats /load /semijoin /bloom-semijoin /expand /scan /users
  net/client.ts        metered network client and WAN time model
  query/algebra.ts     relational algebra trees and printer
  query/localizer.ts   localization program, static and run-time reduction
  query/optimizer.ts   cost model, strategy choice, Bloom FPR choice
  monitor/server.ts    monitor API + Server-Sent Events
  monitor/dashboard.html  single-file dashboard
  bin/site.ts          one site as a standalone process
  test/verify.ts       test suite
results/               experiment output (tables, JSON, scale chart)
REPORT.md              project report
DEMO.md                live-demo script
slides.html            presentation (open in a browser; arrow keys to navigate)
```

## Troubleshooting

- **Port already in use:** another monitor or demo is still running. Stop it, or pass `--port` / `--site-port`. The tests use ports 7501–7604 and the experiments use 7701–7824.
- **`dashboard.html not found`:** run the monitor from the project folder. It reads the file from `src/monitor/`.
