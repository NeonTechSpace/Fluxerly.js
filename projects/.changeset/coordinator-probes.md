---
"@neontechspace/fluxerly": minor
---

### Match shared rate-limit grants to their responses

Both clients echo the optional `requestId` from an immediate coordinator grant in the matching report. A delayed response from another host can no longer reopen a shared bucket while the refill request is still in flight

Upgrade the coordinator and bot hosts together to use this protection. If a host disappears, the server charges its request and waits for another full refill interval before trying again. Incomplete rate information still requires a full reset

Shutdown aborts pending reports and gives the coordinator up to the configured timeout to finish cleanup. Reports do not delay ordinary requests
