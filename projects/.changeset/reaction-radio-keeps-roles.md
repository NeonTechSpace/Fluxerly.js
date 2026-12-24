---
"@neontechspace/fluxerly": minor
---

### Keep a reaction radio's role in step with the message

- **Take a role back with `onDeselect`:** The new radio callback runs when a user's choice is gone and no other choice replaced it. Give a role in `onSelect` and take it back here. Both run in order for each user, also for a reaction from before a restart, which a separate `messageReactionRemove` handler with `isSelfEcho` cannot guarantee
- **Fewer lost picks:** For a user it does not know yet, the radio now reads which other options they have, with one request each, and removes only those. It used to remove every other option without looking, which could take a second pick made in that moment. A radio attached to a client now also notices a second pick while the first one is still being processed
- **Lost picks are visible:** A removal that is already on its way to Fluxer can still take a reaction the user adds again. The earlier choice then stays, `onSelect` does not run for the lost pick, the outcome of `handle` has `skipped: "lost"` and `onDeselect` runs with the reason `lost`. A pick that the user takes back before its turn is skipped as well
- **Own handlers keep the order:** The `handle`, `handleBatch` and `handleRemove` methods now take the arguments of an event handler, so `client.on("messageReactionAdd", radio.handle)` or `radio.handle(reaction, signal, context)` passes the event context on. The radio then knows which event came first when a slow handler runs a removal after a newer pick. In the Effect API the context is the second argument. Bots that use `attach` need no change. A bot that calls these methods itself should pass the context, because without it a late `handleRemove` cancels a newer pick of the same emoji
- **Returned errors count:** An action, `canSelect`, `onSelect` or `onDeselect` callback that returns an Err result now fails like one that throws, so the error reaches `onError`. In JavaScript, an Err returned from `canSelect` used to accept the pick

The reads need no new permission. Custom clients without `messages.fetchHasReaction` keep working, but still remove other options without looking. An offline test that expects a removal request for each other option on a first pick now sees reads instead.
