---
"@neontechspace/fluxerly": minor
---

### Use reaction radios and action bars in Effect bots

`createReactionRadioEffect` and `createReactionActionBarEffect` from `@neontechspace/fluxerly/panels` work like `createReactionRadio` and `createReactionActionBar`, with callbacks that return Effects. The failures and services of every callback stay in the types. The `attach` Effect subscribes in the current scope, closing the scope or shutting down the client interrupts running callbacks, and a failed callback reaches `onError` or the log like any other event handler
