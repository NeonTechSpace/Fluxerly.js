---
"@neontechspace/fluxerly": minor
---

### Read the token warning setting

Both clients expose the optional token warning setting on a modified `client.instance.fetchExperiments()` result. Read `result.assignments.tokenSendWarning?.enabled` to distinguish an enabled warning from a disabled or unreported one. The setting controls the Fluxer app's warning and does not filter outgoing bot messages
