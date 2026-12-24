---
"@neontechspace/fluxerly": patch
---

### Fix CLI gaps on Windows

- **`fluxerly triage --run`:** Ctrl+C now waits up to 7 seconds for the command to shut down cleanly, as on Linux and macOS. Previously `triage` ended first and left the command running
- **`fluxerly simulate --export`:** A test exported to another drive than the bot now imports it by its full address. Previously the import path was invalid
