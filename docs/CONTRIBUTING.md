# Contributing

**Come say hi first:** Contributions have a better chance when the maintainers already know who is behind them. A good place for that is [NeonSpace](https://fluxer.gg/3mLzbf87), the project's Fluxer server. Talking an idea through there builds trust on both sides and clears up questions before any code is written. Joining is optional, and contributions from outside are welcome too

## Key rules first

- **Get permission before opening a PR:** Without general vouch status, a PR needs a maintainer's permission on an open issue first, plus `Issue: #123` in the PR body
- **PRs must use an allowed model:** Without general vouch status, every PR needs at least one main model. List every main model under `Models used`. Each must appear under `allowedModels` in the [contribution policy](/.github/contribution-policy.json). A model can check how the change affects the rest of the project without writing the code
- **Issues and discussions need no model:** Issues and discussions may be written with no model at all. On an issue without general vouch status, write `None` under `Models used` if no model was used
- **Mark model-written text:** Any text written or aided by a model in a PR, issue, discussion, or comment needs a short note naming the model (maintainers are exempt)
- **Use the right place and a current Stable release:** Post bugs and doc problems in Issues (current major Stable releases only), feature ideas in Ideas discussions, usage questions in Q&A, and security issues privately under [the security policy](/docs/SECURITY.md)
- **Spare-time project:** Fluxerly.js is volunteer work provided as is, with limited review time and no promise to review, fix, or merge a submission

## First contribution

1. Search existing issues, discussions, and docs first
2. Open an issue for a bug or doc problem, or start an Ideas discussion for a new feature
3. Comment on the open issue to ask for permission to work on it, and wait for a maintainer's grant
4. Follow the [repository guide](/docs/REPOSITORY.md) to make one focused change, run `pnpm verify:changed` during work and the full relevant checks before submitting, and review against the [review guide](/REVIEW.md)
5. Open a PR with `Issue: #123` (using the real issue number) and `Models used` filled in, then answer review questions

## Permission to submit a PR

External contributors need either general vouch status or a maintainer's permission for one specific open issue

For issue-specific permission, the grant must name the PR author. Include `Issue: #123` (with the real issue number from this repository) in the PR body and link the grant. Permission given to one person does not transfer to anyone else

General vouch status allows opening PRs, not skipping review or approving new features

Features and intentional behavior changes always need maintainer approval of direction and scope before coding, including for vouched contributors. Start in Ideas discussions and explain the problem, current options, goal, and tradeoffs. Once accepted, the agreed scope goes in an issue and is linked in the PR. A link, thumbs up, or agreeing a problem exists is not approval to build it

PRs without permission close automatically with an explanation. After receiving permission, edit the PR body to add `Issue: #123` and the PR reopens automatically. GitHub cannot reopen a PR whose branch was deleted or force-pushed after closure, so open a new PR in that case

## Model-assisted contributions

Model-assisted work is welcome when the contributor takes full responsibility for the result. Read the entire diff for unintended or unrelated edits, verify the change, and be ready to explain the behavior, design choices, and checks in review

Model output and model reviews do not prove a change is right on their own

### Allowed models

Models listed under `issueOnlyModels` in the [contribution policy](/.github/contribution-policy.json) may help write issues. They must never write or review code, even as subagents

For contributors without general vouch status, the automated check reads the declared main model of each session

- **PRs:** Every main model used to implement or review the change must appear in `allowedModels`. A PR that also lists an issue-only model fails the check
- **Issues:** Reports may use models from `allowedModels` and `issueOnlyModels`. A model used only to file the issue belongs in the issue disclosure alone

**Why PRs need a model:** This project has many moving parts that depend on each other. Models are better than humans at seeing how all those parts work together. A model does not have to write the code, as long as an allowed model is used to understand the impact of the change and find anything else that needs to change with it

Being on the list makes a model eligible, not right for every task. A maintainer decides whether the model fits the change and may ask for the work to be redone with another allowed model

A model being retired can stay accepted until the `allowedUntil` date in the list, so work already in progress is not cut off

### Disclose models used

Without general vouch status, every PR and issue needs a `Models used` section with one line per main model:

```text
- Model: (model id) | Harness: (harness)
```

Use the exact model version and the harness that ran it. Do not list subagents

- **PRs:** List every main model used for the change. At least one is required. Do not write `None`
- **Issues and discussions:** May be submitted without a model. On an issue, write `None` under `Models used` if no model was used

Vouched contributors and maintainers may include the section but do not have to

A PR or issue from a contributor without general vouch status closes automatically when the section is missing, badly formatted, says `None` on a PR, or names a model unavailable for that type of submission. The closing comment explains what failed. Edit the PR or issue to fix the section, and it reopens automatically

The check reads only what is declared and cannot tell which model actually ran. An inaccurate declaration breaks this policy

### Identify model-written prose

Any model-written text in a PR body, issue body, discussion, comment, or other public post must include a short note with the real values

Text a model wrote on its own:

```markdown
> [!NOTE]
> Sent by (model) on behalf of (username)
```

Text the author edited:

```markdown
> [!NOTE]
> Reviewed by author, aided by (model)
```

If more than one model wrote the text, name each one

Text written entirely by a human needs no note, even when a model posts it. For PRs, this does not remove the `Models used` requirement where it applies

Maintainers do not need the note

## Where to post and supported versions

- **SDK bugs and doc problems:** Open an issue. To diagnose a bot or SDK problem with a coding agent, run `npx --no fluxerly triage` (or `pnpm exec fluxerly triage`) and file with the [Triage report](/.github/ISSUE_TEMPLATE/via-triage.yml) template
- **Feature ideas:** Open an Ideas discussion
- **Usage questions:** Ask in Q&A discussions
- **Security vulnerabilities:** Report privately through [the security policy](/docs/SECURITY.md)

Search existing issues, discussions, and docs before opening a report, and keep each report focused on one problem

### Versions in scope

Public issues cover only Stable releases in the current major. Previous majors and all nightly builds are out of scope. Before reporting a bug found on an excluded version, reproduce it on a current Stable release and report that exact version

Doc reports must cover an in-scope version and match the installed SDK version. Security reports follow [the security policy](/docs/SECURITY.md)

## Preparing a PR

### Solve one problem per PR

Keep each PR focused on one underlying problem. Include the code, types, tests, examples, and docs needed for that change. Put unrelated fixes, cleanup, or optional refactoring in separate PRs

Focused bug fixes, reliability fixes, speed improvements, and needed maintenance are the most likely to be accepted. Unsolicited features, opinionated rewrites, and unrelated cleanup are not

### Explain the change clearly

Use the PR template. Explain the problem, the resulting behavior, why this approach fits, and any key design choices or open questions without narrating every file

Call out changes to public methods, types, defaults, errors, or behavior. Update matching source comments, docs, and examples per the [public API documentation completion gate](/docs/DOCUMENTATION.md#public-api-documentation-completion-gate)

Setup, code layout, and check commands live in the [repository guide](/docs/REPOSITORY.md). Shared workspace commands run from [projects/](/projects/) using the pinned Node.js and pnpm versions. Follow [the documentation rules](/docs/DOCUMENTATION.md) when changing docs

### Show real verification

Describe the tests or manual checks actually run and what they showed. A checked box or "tests pass" alone is not enough

For a bug fix, add a deterministic regression test that fails without the fix and passes with it where feasible, or explain why it is not possible. Timing, machine speed, test order, and shared state must not change test outcomes

Include exact SDK, Node.js, and Effect versions when relevant. State whether checks used in-memory tests or a live Fluxer instance. When touching recovery, cancellation, or shutdown, verify failure and cleanup paths too

Run `pnpm verify:changed` during work and the full relevant checks in [development checks](/docs/REPOSITORY.md#development-checks), then review the diff against the [review guide](/REVIEW.md). Live checks must use the sandbox and cleanup rules in the [live check guide](/projects/sdk/tests/live/README.md). List any checks that could not run, why they were blocked, and what remains unverified

For visual changes, upload clear before/after screenshots (or a short recording when motion or timing matters) to GitHub rather than committing PR-only assets. Remove all tokens, credentials, and private data from code, logs, and uploads

## Community standards and review

Respectful, constructive contributions are welcome. The following are not:

- Demanding features, fixes, or replies
- Rude, dismissive, or condescending language
- Treating maintainers like paid support
- Shaming anyone for mistakes or decisions

Maintainers may hide comments, lock threads, or block accounts for this behavior without warning

Permission to open a PR does not promise review or merging. A PR may be declined, deferred, or sent back for a smaller scope or better proof

If a PR is closed for missing permission, scope, proof, or model info, fix that reason before asking again. Do not keep reopening it unchanged

Maintainers can find access and command guides in [contribution administration](/docs/CONTRIBUTIONS.md)

This is volunteer work. Be patient during review
