---
"@neontechspace/fluxerly": patch
---

### Shut down from a collector callback

An `onMessage` or `onReaction` callback in the default API can now `await client.shutdown()`, with or without `drainMs`. Previously the callback and the shutdown waited for each other forever. The collector ends with `ClientClosedError`, as in the Effect API, and nothing is reported as a failed callback

Shutdown still waits for a callback that starts it without awaiting it, and cleanup failures are still logged and reject with `SdkDefect`
