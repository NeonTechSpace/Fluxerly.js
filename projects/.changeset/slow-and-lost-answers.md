---
"@neontechspace/fluxerly": patch
---

### Wait less for rate limits after slow or lost answers

- **A lost request costs one refill:** When it used the last free request of a rate limit, the bot tries again after one refill instead of the full reset
- **A slow answer no longer holds up the others:** While a limit is used up, the bot sends one request for each refill and no longer waits for the previous answer first. Other answers that show free requests end the wait at once
- **Fewer HTTP 429 responses:** Requests that got no answer count when the bot works out how long a used-up limit takes to refill
- **Fewer timeouts under constant overload:** A request that waited for a rate limit until less time was left than the fastest recent answer took now fails with reason `rateLimit` and outcome `notDispatched`. Previously it was sent and usually ended in a timeout with outcome `unknown`
