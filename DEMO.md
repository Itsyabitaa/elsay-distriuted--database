# Live demo script (S6-07)

Target length: **under 10 minutes**. Rehearse twice, then record. Screen recording is done by a person; this is the script.

## Before you start

```bash
npm install && npm run build
npm test                      # must show 29/29 passed
npm run monitor               # leave running; open http://127.0.0.1:7100
```

- Use the default `npm run monitor` so the simulated WAN delay is on and queries visibly take a few hundred ms. Add `-- --no-delay` if the machine is slow.
- Close other apps on ports 7100–7104.
- Zoom the browser to 110–125% so the recording is readable.

## Run of show

| Time | Tab / action | Say |
|---|---|---|
| 0:00 | **Sites** tab | "Four sites on three continents, plus South America with no site of its own. Latencies on the links. Header: 20,000 users, 273,000 friendships." |
| 0:45 | Point at the map pills | "Each site holds its region's unit. Frankfurt also holds a dashed replica of Africa — the allocator decided that, we'll see why." |
| 1:15 | **Fragmentation & allocation** tab | "32 minterms, 27 contradictory, 5 kept. Users fragmented by region; friendships derived from users, so each friend list lives with its owner. All three correctness rules pass." |
| 2:15 | Scroll to the cost table | "Placement cost per site; the highlighted cell is the cheapest. SA lands on Virginia." |
| 2:45 | Replication table | "A replica only when read benefit beats update cost. Only Africa→Frankfurt passes: benefit 1.11 M vs cost 0.90 M, because Africa's cross-region friends are mostly European." |
| 3:30 | **Query console**: user is pre-filled (4000720), strategy *optimizer*, **Run query** | "An African user. Home site S1." |
| 4:00 | Eliminated fragments | "Static reduction: 4 of 5 fragments eliminated from the seed lookup, with the reason. Run-time reduction routes each friend id only to its own fragment." |
| 4:30 | Optimizer cost table | "Estimated bytes for all five strategies per fragment; ship-whole is megabytes, the rest kilobytes. The optimizer picks per fragment." |
| 5:00 | Reduced tree + phases | "Three phases, one message per fragment, 280 ms simulated — the slowest link." |
| 5:30 | **Compare all strategies** (seeds 40) → Strategy comparison tab | "Log scale. Ship-whole about 4 MB, every semijoin variant about 300 KB, the optimizer lowest. Blue measured, orange estimated — the cost model is close. Table view: every answer matches the centralized reference." |
| 6:45 | **Sites** tab → **Stop site** on S1 | "Crash Johannesburg. It goes red within 2 seconds." |
| 7:00 | Query console → Run query (same user) | "Same African user: coordinator is now S2, the Frankfurt replica. Same answer. No message went to S1." |
| 7:45 | Sites → **Stop site** on S3 | "Now Virginia, which holds North and South America with no replica." |
| 8:00 | Query console → clear user id, region **NA**, Run query | "The query fails cleanly: *fragment NA is unavailable*. No partial answers." |
| 8:30 | Start S1 and S3 again → **Activity** tab | "Everything back. Activity shows each query with its coordinator, traffic and failover, plus the live message feed." |
| 9:15 | Theme button | "Dark mode, works offline, no external libraries." Wrap up. |

## If something goes wrong

- **The page shows "disconnected":** the monitor process stopped. Restart `npm run monitor` and reload the page.
- **A query is slow:** restart with `npm run monitor -- --no-delay`.
- **Ports are busy:** `npm run monitor -- --port 7200 --site-port 7201`.
