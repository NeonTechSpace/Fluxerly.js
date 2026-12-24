---
"@neontechspace/fluxerly": patch
---

### Stop reporting a normal shutdown as a failed command

Effect bots no longer log an error or call `onError` when they shut down while a handler or command waits for `ask`, `confirm`, `paginate`, a collector or an event. Scheduled tasks and collector callbacks stay quiet as well. Effect tests with an open prompt no longer fail with `UnhandledTestFailuresError` at shutdown

In both APIs, a handler or command that calls `ask` or `waitFor` after a draining shutdown began now ends quietly too when it passes on the resulting `ClientClosedError`

Shutdown now interrupts all running handlers at once instead of one after another. A `ClientClosedError` from another client, or one that the bot raises itself, is still reported
