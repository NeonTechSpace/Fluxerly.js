---
"@neontechspace/fluxerly": patch
---

### Share rate limits between hosts without long waits

Bots on several hosts that share one `RateLimitCoordinator` server no longer pause for seconds while Fluxer still accepts requests. The server now follows Fluxer's refills for all hosts together, as each client already does on its own, and hosts meet fewer HTTP 429 responses. Upgrade the coordinator server and the bot hosts to get the full effect

- **Every immediate grant has a `requestId`:** The server matches each report to its grant, so late, lost and reordered reports cannot add requests that another host used. When a host stops without reporting, its requests count as possibly spent for up to 30 seconds
- **Older hosts keep working:** Hosts that send no `requestId`, from before 1013.0.0, wait as before. New hosts also work with an older server
- **Custom coordinators need no change:** One that returns a `requestId` with every immediate grant can count requests in flight the same way. If a newer rate limit holds a granted request back, the client now keeps a grant with an ID for up to 5 seconds instead of asking for another one

A lost request no longer costs a single bot the full reset either. When it used the last free request of a rate limit, the bot tries again after one refill
