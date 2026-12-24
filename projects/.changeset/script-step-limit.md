---
"@neontechspace/fluxerly": major
---

### End scripts that get stuck

`fluxerly simulate --script` no longer waits forever for a handler that never finishes. Each step gets two minutes of real time. A step that is still running then ends the run with exit code 1, also without `--strict`, and the message names its line and what was still running, such as a command, a scheduled task or a request. With `--json`, the step has a `stuck` field with the same facts. Commands piped in with `--json` and `fluxerly audit --script` have the same limit, and so do the bot's start and `teardown`, with at least 30 seconds

**Check scripts with steps that take longer than two minutes.** Pass `--timeout <duration>`, such as `--timeout 5m`, to `simulate` or `audit`. Time that `:clock` skips does not count. In Effect mode, a handler that sleeps or waits for another message does so in real time

Sessions at the prompt have no limit. An exported test leaves its limit to the test runner, such as `node --test --test-timeout=30000 --test-force-exit`
