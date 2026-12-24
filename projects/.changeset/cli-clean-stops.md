---
"@neontechspace/fluxerly": patch
---

### Stop and exit CLI commands reliably

- Pressing Ctrl+C or ending `fluxerly triage --run` stops the launched bot and every process it started. Previously the bot could stay connected in the background and answer twice after a restart. On Linux and macOS the bot gets up to 7 seconds to shut down, also when `--timeout` ends the run
- The `fluxerly dev` command stops even when a handler never finishes. It waits up to 5 seconds, and a second Ctrl+C ends it at once
- The `fluxerly simulate` and `fluxerly audit` commands exit after a run even when the bot file leaves a timer, server or connection pool open. They write all output first, keep their exit codes and give leftover work up to 5 seconds. Close such resources in `teardown` to exit without the wait
- The `fluxerly simulate` prompt runs lines typed or pasted while a step is still running, and Ctrl+C interrupts a step that never finishes
- The `fluxerly triage` command stays open while a coding agent handles Ctrl+C itself
- Closing the output early, such as with `fluxerly simulate ... | head`, ends the command quietly
