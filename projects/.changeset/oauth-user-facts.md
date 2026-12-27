---
"@neontechspace/fluxerly": major
---

### Stop reporting made-up facts about people who log in

`OAuthClient.fetchUser` returned private fields that Fluxer fills with the same placeholder for everyone. A login page could read that a person has no two-factor authentication, is not staff or has an unverified address, although Fluxer had not said so. `OAuthUser` now has only the fields that carry real information:

- **Kept:** The public user fields, `bio`, `pronouns`, `accentColor`, `banner` and `bannerColor`, and `email`, which is null without the `email` scope
- **`verified`:** Present only together with an address, so request the `email` scope and check `email` first
- **`premiumType`:** Now the person's real value, or null when Fluxer withholds it
- **Removed:** `mfaEnabled`, `nsfwAllowed`, `premiumSince`, `isStaff` and the other private fields

The edge client's `fetchCurrentUser` also leaves out `verified` when there is no address

**Remove code that reads a removed field.** No scope provides them. Code that types the result as `SelfUser` still compiles, but those fields are now undefined, so change the type to `OAuthUser`
