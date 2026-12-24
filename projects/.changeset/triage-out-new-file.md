---
"@neontechspace/fluxerly": major
---

### Keep existing files with `triage --out`

The `fluxerly triage --out` command refuses a file that already exists, before it runs a `--run` command. Previously a path such as `bot.js` or `package.json` was replaced without a warning. A script that writes to the same brief on every run must delete the old file first or choose a new name
