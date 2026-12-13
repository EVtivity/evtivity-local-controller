# Store load results

The store load test (`test/load/store-load.test.ts`, `npm run test:load`, plan Task 2.9) drives the real store worker and a real controller at the design target: 200 EVSEs at a 10 s meter interval (F13). It fails above these budgets: group commit p99 100 ms, event loop delay p99 20 ms, relay latency the LC adds p99 50 ms, a full cycle under 1 s. The relay figure is the p99 through the LC minus the p99 of the same frames sent straight to the CSMS stub in the same process, so the test harness's own TLS and compression costs cancel out.

| Measure                                            | Image, linux/arm64 (Docker on an Apple M-series Mac) | Native, darwin-arm64       |
| -------------------------------------------------- | ---------------------------------------------------- | -------------------------- |
| Group commit p99, online                           | 57.8 ms                                              | 53.6 ms                    |
| Group commit p99, offline queue at the target rate | 74.1 ms                                              | 53.1 ms                    |
| Event loop delay p99                               | 9.2 ms (online), 10.3 ms (offline)                   | 6.5 ms, 6.7 ms             |
| Relay latency added, p99                           | 1.6 ms (via 5.3 ms, direct 3.8 ms)                   | 1.4 ms                     |
| Longest cycle (records read and written, log row)  | 59.5 ms                                              | 56.1 ms                    |
| Offline hour queued (72,000 TransactionEvents)     | 6,163 rows/s                                         | 9,195 rows/s               |
| Drain in seq order per station                     | 1,390 rows/s                                         | 1,571 rows/s               |
| Average queued row size (encrypted, WAL included)  | 1,018 bytes                                          | 1,018 bytes                |
| Bytes written per hour at the online target load   | 48.7 MB (about 1.2 GB a day)                         | not measured (needs Linux) |

Measured 2026-12-13 on Node 26.15.0. The group commit p99 sits just above the 50 ms commit window by design: one fsync serves every write that arrived inside the window. Flash wear check: 1.2 GB a day is about 0.43 TB a year at the online load; compare bytes per day x 365 x service years with the device's rated endurance (TBW). Store quota: at about 1 KB per queued TransactionEvent, the default 2048 MB quota holds about 2 million rows, which is about 29 hours offline for 200 EVSEs at a 10 s interval, or about 12 days for 20 EVSEs.

Still to run: the reference gateway class of F13 (a 4-core 64-bit ARM industrial gateway with 4 GB RAM and industrial eMMC, plus one x86-64 run), a manual release step for a stable release, and the weekly CI run (`load.yml`, inside the image on the runner).
