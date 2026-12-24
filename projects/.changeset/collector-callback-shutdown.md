---
"@neontechspace/fluxerly": patch
---

### Shut down from a collector callback

An `onMessage` or `onReaction` callback in the default API can now `await client.shutdown()`, with or without `drainMs`. Previously the callback and the shutdown waited for each other forever. The collector ends with `ClientClosedError`, as in the Effect API, and nothing is reported as a failed callback

Awaiting something chained on the shutdown works as well, such as `await client.shutdown().map(report)`. Shutdown still waits for a callback that starts it and awaits neither the shutdown nor what is chained on it, so other awaited work, such as saving data, finishes first. An `await` in a function that the callback calls counts as its own, even when nothing waits for that function. Cleanup failures are still logged and reject with `SdkDefect`
