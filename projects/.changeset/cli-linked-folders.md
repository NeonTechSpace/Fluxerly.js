---
"@neontechspace/fluxerly": patch
---

### Use the CLI in linked folders

- **`fluxerly invite --from`:** Finds the bot when its folder is reached through a link, as temporary folders on macOS are. Previously it reported that the file was outside the project
- **`fluxerly dev`:** Reloads after a change to a local helper in such a project. Previously only changes to the entry file were noticed
