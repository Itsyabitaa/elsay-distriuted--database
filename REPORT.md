# Distributed Social Graph DB — Project Report

**Team:** Dev 1 · Dev 2 · Dev 3 · Dev 4 *(fill in names)*
**Course topics covered:** Ch. 3 Distributed database design · Ch. 4 Data localization · Ch. 5 Distributed query optimization

---

## 1. Problem

A social network stores who is friends with whom. Its users live on five continents, but the company runs only four data centers, connected by wide-area links with 40–170 ms one-way latency. The most frequent query is **friend suggestions**: for a user *u*, find people who are friends of *u*'s friends but not yet friends of *u*, ranked by number of mutual friends.

Run against a centralized database this is a self-join of FRIENDSHIP. Spread across four sites, a naive plan ships whole relations across the WAN. The goal is to design the distribution (what to store where) and the query processing (how to evaluate the join) so that:

1. every answer is exactly the centralized answer,
2. WAN traffic and response time are as small as possible,
3. the system keeps answering when a site fails, as long as some copy of the needed data is alive.

## 2. Data and workload

| | |
|---|---|
| Schema | `USERS(id, name, region, joined)`, `FRIENDSHIP(src, dst, since)` with each friendship stored in both directions |
| Size (default) | 20,000 users, 273,000 FRIENDSHIP rows (average degree 13.65) |
| Degree distribution | heavy-tailed: median 7, 99th percentile 151, maximum 220 |
| Locality | 82.0% of friendships are within a region; communities give a clustering coefficient of about 0.14 |
| Regions | NA 22%, SA 12%, EU 24%, AF 14%, AS 28% of users |
| Cross-region ties | follow an affinity matrix, e.g. 70% of Africa's cross-region friendships are with Europe |

The data is synthetic and fully deterministic: the same seed always produces identical data. User ids encode the home region (`id = regionCode × 10⁶ + n`), so any component can tell a user's region from the id alone.

## 3. Design

### 3.1 Architecture

```
+----------------- coordinator (runs at the seed user's home site) -----------------+
|  localizer  ->  optimizer (cost model + catalog statistics)  ->  executor         |
+-----------------------------------------------------------------------------------+
      |  HTTP/JSON: every message metered (bytes) and timed                |
      |  (2 x latency + bytes / 100 Mbit/s)                                |
+--------------+   +----------------+   +--------------+   +----------------+
| S1           |   | S2 Frankfurt   |   | S3 Virginia  |   | S4 Singapore   |
| Johannesburg |   | EU             |   | NA           |   | AS             |
| AF           |   | AF (replica)   |   | SA           |   |                |
+--------------+   +----------------+   +--------------+   +----------------+
      |  health checks every 2 s, stop/start, live events (SSE)            |
+-------------------------- monitor server + dashboard -----------------------------+
```

Each site is a real HTTP server. They run in one process by default, or as four separate OS processes with `--spawn`; the results are identical either way.

### 3.2 Fragmentation (Ch. 3)

**Minterms.** The simple predicates are `region = 'NA'`, …, `region = 'AS'`. Their 2⁵ = **32** minterms reduce to **5**: 26 contain two or more positive literals (region is single-valued) and 1 contains none (region always takes one of its five values), so **27 are contradictory** and eliminated.

**Primary horizontal fragmentation:** `USERS_r = σ[region = r](USERS)`.

**Derived horizontal fragmentation:** `FRIENDSHIP_r = FRIENDSHIP ⋉[src = id] USERS_r`. Each edge is stored with its src user, so a user's whole friend list is on one site. Loading an edge whose src user doesn't exist raises an error.

**Correctness.** Both relations pass completeness (no tuple lost), disjointness (no tuple in two fragments) and reconstruction (the union of the fragments equals the relation): 20,000 of 20,000 users and 273,000 of 273,000 edges.

### 3.3 Allocation (Ch. 3)

`{USERS_r, FRIENDSHIP_r}` form one **allocation unit**, because the query always needs both together.

The **workload is derived from the data.** A suggestion query by a user in region *o* reads the FRIENDSHIP fragment of each friend, so unit *r* gets `2 × |edges(src ∈ o, dst ∈ r)|` reads from *o*, assuming 2 queries per user per period. Updates are `users_r × updates-per-user` (default 4).

**Placement:** `cost(r, s) = Σ_o (reads_o + updates_o) × latency(o, s)`. Units are placed largest first, each on its cheapest site that still has capacity (70% of all rows per site).

| Unit | S1 Johannesburg | S2 Frankfurt | S3 Virginia | S4 Singapore |
|---|---:|---:|---:|---:|
| NA | 16,561,610 | 6,092,500 | **2,275,160** | 14,635,260 |
| SA | 11,722,030 | 6,670,200 | **4,133,480** | 11,031,040 |
| EU | 12,245,750 | **2,621,180** | 7,031,860 | 13,532,500 |
| AF | **2,110,900** | 6,744,370 | 10,116,350 | 11,915,810 |
| AS | 22,965,530 | 14,451,540 | 17,618,820 | **3,114,900** |

South America has no site, and its cheapest site is Virginia (60 ms away).

**Replication (all-beneficial-sites).** A replica of unit *r* at site *s* is added while

- *benefit* = Σ_o reads_o × (latency to the nearest existing copy − latency to *s*), is greater than
- *cost* = updates_r × latency(primary, *s*), the cost of propagating every update.

Each round adds the candidate with the largest net benefit. Benefit and cost are recorded for every candidate. With the defaults, exactly one replica is beneficial: **AF at S2 Frankfurt** (benefit 1,113,330 vs cost 896,000).

### 3.4 Localization (Ch. 4)

The global query

```
top-k[mutual desc]( γ[f1.src, f2.dst; count(*)] ( σ[f1.src = u](FRIENDSHIP f1) ⋈[f1.dst = f2.src] FRIENDSHIP f2 ) minus u and u's friends ⋈ USERS )
```

is localized by replacing each relation with the union of its fragments. It is then reduced in two phases:

- **Static reduction (phase 1).** `σ[f1.src = u]` is pushed into the union. `regionOf(u) = 'AF'` contradicts the predicate of the other four fragments, so they are eliminated, each with a stated reason, e.g. *"src = 4000720 ⇒ regionOf(src) = 'AF', contradicts the predicate regionOf(src) = 'NA'"*. The seed lookup reads **1 of 5** fragments.
- **Run-time reduction (phase 2).** The join with `f2` depends on friend ids that are only known after phase 1. Each friend id is routed only to its own region's fragment, and fragments that receive no ids are skipped. The same is done for USERS in the profile-fetch phase.

The **catalog** holds the fragment definitions, where every copy lives, per-fragment statistics gathered from the sites (`/stats`), and site status. **Replica selection** picks the nearest live copy, and a local copy always wins.

### 3.5 Query optimization (Ch. 5)

The query runs in three phases. Each phase sends **one message per fragment**, even for a batch of N seed users:

1. **Seed lookup:** friend lists of the seeds.
2. **Join:** the friends' friend lists, using one of five strategies per fragment.
3. **Profile fetch:** names of the top-k suggestions.

| Strategy | Request | Response |
|---|---|---|
| ship-whole | fragment name | the whole fragment |
| broadcast semijoin | *all* friend ids, to *every* fragment | matching `(src, dst)` |
| localized semijoin | only the ids living in that fragment | matching `(src, dst)` |
| Bloom semijoin | Bloom filter of those ids (base64) | `(src, dst)` matching the filter, false matches removed at the coordinator |
| aggregation push-down (`/expand`) | `(seed, friend)` pairs | `(seed, suggestion, count)`, already aggregated at the site |

**Cost model.** Every site reports, per fragment: rows, Σdeg, Σdeg², average row bytes, and a sampled **duplicate factor** (2-hop paths ÷ distinct endpoints). From these the optimizer estimates request and response bytes per fragment:

- expected rows returned for *n* friend ids = *n* × **friend degree**, where friend degree = Σdeg² / Σdeg. A friend has more friends than an average user (the friendship paradox), and this formula captures that.
- Bloom: filter bytes + false-positive rate × (other users) × average degree × row bytes. The false-positive rate itself is **chosen by cost** from 10 candidates (0.05%–30%).
- Expand: paths ÷ duplicate factor, scaled by how many friends of the *same* seed land in the fragment, because duplicates only arise among one seed's friends.

The optimizer picks the cheapest strategy **separately for each fragment**. It minimizes total WAN bytes or, if chosen, response time (a phase lasts as long as its slowest message). Fragments on the coordinator's own site cost 0 WAN bytes under every strategy.

### 3.6 Failure handling

The monitor pings every site every 2 s. A site that is stopped, or stops answering mid-query, is marked down. The coordinator then retries the same fragment on the next live copy.

- **Stop S1:** queries for African users run with S2 (which holds the AF replica) as coordinator and return the correct answer.
- **Stop S3:** NA and SA have no other copy, so the query fails cleanly with *"fragment NA is unavailable"*. It never returns a partial answer.

## 4. Features

| Area | Feature | Plan ids |
|---|---|---|
| Data | seeded generator, region-encoded ids, both-ways edges | F-27, NF-09 |
| Ch. 3 | minterms, primary and derived fragmentation, correctness rules | F-01 – F-05 |
| Ch. 3 | allocation units, data-derived workload, cost placement, all-beneficial-sites | F-06 – F-09 |
| Ch. 4 | catalog, statistics, replica selection, localization, static and run-time reduction, algebra trees | F-11 – F-17 |
| Ch. 5 | five strategies, cost model, per-fragment choice, two objectives, Bloom FPR by cost | F-18 – F-22 |
| Engine | site servers, three-phase coordinator, batching, metered network, WAN time model | F-23 – F-26 |
| Tools | console demo, monitor dashboard (5 tabs, light/dark, offline), failure simulation | F-28 – F-36 |
| Quality | 35 automated tests, every strategy checked against the reference, multi-process mode | NF-01 – NF-11 |

## 5. Results

All numbers come from `npm run experiments` (seed 42). The full tables are in [`results/experiments.md`](results/experiments.md). **Every answer of every strategy in every experiment matched the centralized reference.**

### Experiment 1 — Strategy comparison

**Single user 4000720** (Africa, friends in all 5 regions, coordinator S1):

| Strategy | Join WAN measured | Estimated | Simulated time |
|---|---:|---:|---:|
| ship-whole | 5.34 MB | 5.34 MB | 418 ms |
| broadcast | 13.1 KB | 12.5 KB | 280 ms |
| semijoin | **12.2 KB** | 11.6 KB | 280 ms |
| bloom | 12.3 KB | 13.7 KB | 280 ms |
| expand | 13.1 KB | 11.7 KB | 280 ms |
| optimizer | 12.6 KB | 11.3 KB | 280 ms |

**Batch of 60 users:**

| Strategy | Join WAN measured | Estimated | Simulated time |
|---|---:|---:|---:|
| ship-whole | 4.16 MB | 4.16 MB | 799 ms |
| broadcast | 532.1 KB | 608.6 KB | 672 ms |
| semijoin | 509.2 KB | 585.8 KB | 672 ms |
| bloom | 506.5 KB | 584.2 KB | 672 ms |
| expand | 533.1 KB | 590.6 KB | 672 ms |
| optimizer | **494.2 KB** | 577.5 KB | 672 ms |

Findings:

- **Ship-whole is 400× worse for one user and 8× worse for a batch.** Any semijoin-style strategy moves only the friend lists actually needed.
- **For the batch, the optimizer is the best plan.** It mixes strategies per fragment (expand for NA/SA/AF, Bloom for EU/AS) and beats the best single strategy by 2.4%.
- **For the single user, the optimizer is 3% worse than plain semijoin.** It chose expand for EU based on an estimate that was too optimistic. With only 7 friends in that fragment, the real duplicate rate was lower than the sampled one. Estimates for one user are noisy (friend lists of a handful of people), and the gaps between strategies are small, so a small estimation error flips the choice. Across 40–60 seeds the estimates are within 20% of measured, and the test suite checks they stay within 2×.
- Response time is dominated by latency (2 × 140 ms on the slowest link), not bandwidth, for every strategy except ship-whole.

### Experiment 2 — Localization benefit

| Query | Fragments contacted (broadcast → localized) | Ids sent | Join WAN | Saved |
|---|---|---|---|---:|
| 1 user, friends in 5 regions | 5 → 5 | 1.5 KB → 444 B | 13.1 KB → 12.2 KB | 7.3% |
| 1 user, friends in 1 region | 5 → **1** | 740 B → 148 B | 477 B → **0 B** | 100% |
| batch of 60 | 5 → 5 | 46.3 KB → 9.4 KB | 532.1 KB → 509.2 KB | 4.3% |

Localization always cuts the request size about 5×, because each id goes to one fragment instead of five. Its effect on total traffic depends on how spread out the friends are. When they are concentrated, whole fragments are skipped and the query can become entirely local. When they span every region, all fragments are needed and the responses (the friend lists) dominate, so the saving is small.

### Experiment 3 — Replication sensitivity

| Updates per user | Replicas | Copies added | AF→S2 benefit / cost |
|---:|---:|---|---:|
| 1 | 5 | NA@S4, EU@S1, EU@S3, AF@S2, AS@S2 | 4.97 |
| 2 | 2 | AF@S2, AS@S2 | 2.49 |
| **4** (default) | **1** | **AF@S2** | 1.24 |
| 8 | 0 | none | 0.62 |

Read benefit does not change with the update rate, but update-propagation cost grows linearly with it, so the number of replicas falls as updates grow. AF→Frankfurt is the most robust replica. Africa's cross-region friendships go overwhelmingly to Europe, and Frankfurt is 75 ms closer than Johannesburg for European readers. At 1 update per user, site capacity, not cost, is what limits replication.

### Experiment 4 — Scale

| Strategy | 10k users | 20k users | 50k users |
|---|---:|---:|---:|
| ship-whole | 2.07 MB | 4.16 MB | 10.23 MB |
| broadcast | 288.6 KB | 340.4 KB | 383.3 KB |
| semijoin | 279.0 KB | 330.9 KB | 373.4 KB |
| bloom | 277.6 KB | 329.6 KB | 372.8 KB |
| expand | **258.7 KB** | 328.6 KB | 366.1 KB |
| optimizer | 264.4 KB | **316.7 KB** | **363.6 KB** |

![Join WAN traffic vs users](results/scale.svg)

Ship-whole grows linearly with the data: 5× the users means 5× the bytes. The semijoin family grows only with the friend lists actually used: 5× the users costs just 1.4× the bytes. The gap between them widens from 8× to 28×. The optimizer is best at 20k and 50k. At 10k it is 2% behind expand, again because of estimation error on small, uneven friend sets.

## 6. Testing

`npm test` runs 35 tests in about 30 s. They cover:

- the id encoding and generator properties (determinism, size, locality, both-ways edges)
- the minterm count, correctness rules and dangling edges
- placement, the default replica and the update-sensitivity trend
- Bloom filters: no false negatives, false-positive rate within 2× of target
- predicate enforcement on `/load`, and WAN metering
- static and run-time reduction
- **every strategy against the reference, for one user and for 40**
- one message per fragment per phase, estimates within 2× of measured, and the time objective
- failover: stop S1, outage of S3, a site dying without notice
- four-process mode
- robustness: a sweep of 60 random users (including users with no friends and the highest-degree user) across every strategy, 40 parallel queries, malformed and hostile requests, and a site crashing while queries are in flight (every query must either return the exact answer or refuse; never a partial one)

Beyond the automated suite, a one-off stress run checked 5,130 queries on three datasets (2k, 5k and 20k users) against the reference, with no mismatch. It also covered the monitor API's input validation and drove the dashboard in a headless browser (all buttons, both themes, zero JavaScript errors).

## 7. Conclusion

The design follows the textbook pipeline end to end. Region minterms give 5 fragments, derived fragmentation keeps each friend list on one site, and cost-based allocation places each unit at home and replicates exactly the one unit whose remote readers justify it. Localization turns most of the global query into single-fragment accesses, and the cost model lets the optimizer pick a plan per fragment.

The main lesson from the numbers: **the big win is choosing any semijoin-style plan over shipping relations** (8–400× less traffic). Choosing *among* semijoin variants is worth a few percent, and at that scale estimation error matters as much as the cost model itself. Across the five measured comparisons (1 user, a batch of 60, and batches of 40 at 10k, 20k and 50k users), the optimizer was best in 3 and at most 3.3% behind the best in the other 2.

**Limitations and future work:**

- Updates are part of the allocation model but are not executed, so there is no replica-consistency protocol.
- The WAN is simulated (latency model plus metered bytes) on one machine.
- Statistics are gathered once at load time.
- Single-user estimates could be improved with per-user degree hints from the seed lookup phase.
