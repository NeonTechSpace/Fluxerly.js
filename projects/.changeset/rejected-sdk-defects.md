---
"@neontechspace/fluxerly": major
---

### Handle rejected SDK operations in batch and panel helpers

The default bulk, preflight and panel helpers now reject with the original `SdkDefect` when a client operation rejects with one. Previously the helper could turn that rejection into an ordinary error result. Enabling partial results or `continueOnError` cannot hide the rejection

Handle unexpected rejections at the bot's error boundary. Continue checking returned results for expected failures
