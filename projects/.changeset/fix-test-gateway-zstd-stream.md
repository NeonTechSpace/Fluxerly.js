---
"@neontechspace/fluxerly": patch
---

Support `gateway: { compress: "zstd-stream" }` in `createTestClient` and `createTestBot` in-memory gateway sessions, including compressed dispatches, client commands, `idle()` settlement, reconnects and resumes with fresh per-connection streams, and stream cleanup on shutdown
