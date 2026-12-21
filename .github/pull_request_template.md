<!--
Contributor guide: /docs/CONTRIBUTING.md

Before opening this PR:
1. Permission is required: General vouch status, or a maintainer grant on a linked open issue (set Issue: #123 below)
2. Without general vouch status, list every main model under "Models used". At least one model is required
3. Model-written text needs one of these notes outside this comment, with the real values:

Text a model wrote on its own:

> [!NOTE]
> Sent by (model) on behalf of (username)

Text the author edited:

> [!NOTE]
> Reviewed by author, aided by (model)

Only human-written text needs no note, even when a model posts it.
PRs still need "Models used" where that rule applies
-->

## Problem

<!--
Describe the concrete problem and its practical impact
For a bug, explain the trigger and expected versus actual behavior
For an approved feature, describe the intended user outcome
-->

## Change

<!--
Explain the resulting behavior and why this approach addresses the problem
Describe important design choices without narrating every changed file
Explain why changes across components belong to the same underlying problem
-->

## Related issue and permission

<!--
Replace the issue number below with the actual issue number from this repository
Contributors without general vouch status must also link the maintainer's grant
for the PR author to work on that specific issue

Features and intentional behavior changes require a link to explicit maintainer
approval of the direction and scope, including for vouched contributors
A linked issue alone does not establish permission or feature approval

Maintainer PRs without an issue may remove the placeholder
-->

Issue: #

## Verification

<!--
Describe the checks actually performed and their observed results
Include relevant test commands, manual reproduction, or measurements
For a bug fix, identify a regression check that fails without the fix and passes
with it, or explain why that evidence is unavailable
For a bug fix, note whether a type invariant, lint rule, or property test was added to prevent this class of bug from recurring

Include exact SDK, Node.js, and Effect versions where relevant
Distinguish in-memory tests from checks against a live Fluxer instance
For recovery, cancellation, or shutdown changes, describe the affected failure
and cleanup paths checked

State checks that could not run, their blockers, and remaining uncertainty
-->

## API and documentation impact

<!--
Describe changes to public methods, types, defaults, errors, or observable behavior
Identify breaking changes and the affected caller workflow
Link updated source comments, documentation, and examples where needed
Public API changes must satisfy /docs/DOCUMENTATION.md#public-api-documentation-completion-gate
Remove this section if there is no API or documentation impact
-->

## Screenshots or recordings

<!--
Optional for changes without a visual effect
For visual changes, include clear before/after screenshots
Use a short recording when interaction, motion, or timing matters
Upload evidence here rather than committing PR-only assets
Remove credentials and private data before uploading
Remove this section if it does not apply
-->

## Review notes

<!--
Identify uncertainty, relevant tradeoffs, or parts needing particular review
Include alternatives where they explain a consequential design choice
Remove this section if there is nothing additional to flag
-->

## Models used

<!--
Required without general vouch status, optional for vouched contributors and maintainers
Check the allowedModels list in /.github/contribution-policy.json before implementation or review
Models in issueOnlyModels must never write or review code, even as subagents
Listing one alongside an allowed PR model still fails the check
A model does not have to write the code, only check the impact of the change and what else needs to change with it
Do not write None here. Saying no model was used is allowed only for issues and discussions
Use one line per main model with its exact version and harness. Do not list subagents
-->

- Model: (model id) | Harness: (harness)

## Contributor confirmation

<!--
Responsibility stays with the contributor regardless of the tools used
Be prepared to explain the intended behavior, important design choices, and
verification, and engage with review findings
-->

- [ ] The final diff has been reviewed for unintended changes and unrelated work
- [ ] Verification results reflect checks actually performed, with limits stated
- [ ] Code, logs, and attachments have been checked for credentials and private data

<!-- This is volunteer work. Be patient during the review process -->
