---
"@neontechspace/fluxerly": patch
---

### Keep panels and reaction controls in step with users

- `syncPanel` and `syncPanelEffect` clear the text or embeds that the new panel no longer has. A panel that changed from an embed to plain text used to keep the old embed. After a lost response, a panel that already looks right is no longer edited again because of trimmed text, link previews or Fluxer's own message flags
- The reaction radio recognizes a user's own un-reaction after their first pick. `isSelfEcho` used to return true for it, so a bot could leave the role in place. A second pick made while the first one is still being processed is also kept, unless its removal was already on the way to Fluxer
- A reaction action bar takes the user's reaction back when its action fails, so the user can try again. The radio does the same when `canSelect` fails. The error still reaches `onError`
- One failing entry in a batch of reactions no longer stops the entries after it
- Panels, radios and action bars remove reactions exactly as the message or event spells them, with or without U+FE0F, and add no second reaction beside one that an earlier version added
