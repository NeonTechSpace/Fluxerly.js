---
"@neontechspace/fluxerly": patch
---

### Create a project from both `init` menus

Running `fluxerly init` in a terminal now continues to the example menu after a language is picked. Previously it stopped there with exit code 13 and wrote nothing, unless `--template` or `--example` was passed

When a new folder is given, the printed next steps start with the `cd` command that enters it
