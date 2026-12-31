---
"@neontechspace/fluxerly": minor
---

A bot started with `runBot` or a supervisor keeps its last 200 log records and writes them to `.fluxerly/crashes` with the error when it crashes. Credentials and values of secret environment variables are masked, the newest five files stay and version control ignores them. Set `logging.crashFile` to `false` to turn it off, or to `true` for a client from `createClient`

`fluxerly triage --log-only` reads the newest crash by itself and shows the error, the bot's own line and what went wrong before it. A triage brief includes a crash from the last 24 hours, and doctor mentions it
