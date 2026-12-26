---
"@neontechspace/fluxerly": minor
---

### Stop running into the same unknown limit

Fluxer can refuse requests without saying which limit was reached, for example when a big job sends hundreds of requests a minute. The bot then waits as asked, but it used to go on at full speed and could be stopped again and again, sometimes for five minutes each time

- **Slower for a while:** After such a refusal, a bot that sent more than 60 requests in the last minute goes on at three quarters of that speed, gets faster every minute and is back at full speed after about 38 minutes. In a simulated job of 4,000 requests against a limit that blocks for five minutes, the bot was stopped 2 times instead of 15 and finished in 26 minutes instead of 77
- **Visible in the logs:** The record of the refusal says how many requests a minute the bot starts with, and `diagnostics().rest.rateLimitHold` has reason `client` while requests wait for the slower pace

Quiet bots never slow down, and limits that Fluxer names do not cause it either. No code needs to change
