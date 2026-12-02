# Contributing

## Read this first

Fluxerly.js is provided as is and maintained in spare time. Work happens when
time allows, with no schedule or guarantee for fixes, features, or replies

Review capacity is limited. Opening an issue, discussion, or PR does not create
an obligation to review, implement, or merge it

Focused bug fixes, reliability improvements, performance improvements, and
necessary maintenance are the most likely to be accepted. Unsolicited features,
opinionated rewrites, and unrelated cleanup are not

Establish the problem before investing in an implementation. Acceptance of a
problem does not automatically approve a proposed solution

## First contribution

1. Find or open an issue
2. Comment on the issue to ask to work on it, and wait for a maintainer to grant permission
3. Follow the [repository guide](/docs/REPOSITORY.md) to set up, make the change, run `pnpm verify:changed` during work and the full relevant checks, and review against the [review guide](/REVIEW.md)
4. Open a PR with `Issue: #123` in its body, using the actual issue number, and fill in its template
5. Answer review questions. A maintainer decides whether the change is merged

The rest of this guide explains each step

## Community standards

Respectful, constructive contributions are welcome. The following are not:

- Demanding features, fixes, or replies
- Rude, dismissive, or condescending language
- Treating maintainers like paid support
- Shaming anyone for mistakes or decisions

Maintainers may hide comments, lock threads, or block accounts for this behavior
without prior warning

## Report the right thing in the right place

- Issues are for SDK bugs and problems with existing documentation. To investigate a bot or SDK problem with a coding agent, run `npx --no fluxerly triage` (or `pnpm exec fluxerly triage`) and file using the [Triage report](/.github/ISSUE_TEMPLATE/via-triage.yml) template
- Ideas discussions are for feature requests and proposals
- Q&A discussions are for usage questions
- Security vulnerabilities must be reported privately through the process in
  [the security policy](/docs/SECURITY.md)

Search existing issues, discussions, and documentation before opening a report.
Keep each report focused on one underlying problem

### Versions in scope

Issues are accepted only for Stable releases in the current major

Previous majors and all nightly releases are out of scope. Before reporting a
problem found on an excluded version, reproduce it on an in-scope version and
report that exact version

Documentation reports must concern documentation for an in-scope version.
Use documentation matching the installed SDK version

Security reports follow the separate supported-version policy in
[the security policy](/docs/SECURITY.md)

## Permission to submit a PR

External contributors need either general vouch
status or explicit maintainer permission to submit a PR for a specific issue

For issue-specific permission, the grant must name the contributor. The PR body
must contain `Issue: #123`, using the actual issue number from this repository,
and link the maintainer's grant. Permission granted to another person does not
transfer through an issue link

General vouch status permits PR submission. It does not approve new features,
exempt a contribution from review, or guarantee acceptance

PRs without the required permission are closed with an explanation of the
missing permission or issue reference. After receiving permission, edit the PR
body so it includes the issue reference, and the PR reopens automatically

GitHub cannot reopen a PR whose branch was deleted or force-pushed after it was
closed. Open a new PR in that case

## Agree on feature scope first

Features and intentional changes to existing behavior require explicit maintainer
approval of the direction and scope before implementation

Start in Ideas discussions. Explain the user
problem, existing approaches, desired outcome, and relevant tradeoffs. If accepted
for implementation, the agreed scope is recorded in an issue and the approval
linked in the PR

A discussion link, issue link, positive reaction, or acceptance of the problem
alone is not implementation approval. This requirement also applies to vouched
contributors

## Solve one underlying problem

Keep each PR focused on one underlying problem. Include the implementation,
types, tests, examples, and documentation needed to solve that problem. Changes
across several components can belong together when necessary for the same outcome

Unrelated fixes, adjacent cleanup, and optional refactoring belong in separate
PRs. Several useful changes do not become one problem because they share a file.
Diff size is context, not a substitute for assessing scope

## Explain the resulting change

Use the PR template. Describe the problem, the resulting behavior, and why the
chosen approach addresses it. Explain consequential design choices and identify
uncertainty without a file-by-file summary or an implementation transcript

Identify changes to public methods, types, defaults, errors, or other observable
behavior. Update the relevant source comments, documentation, and examples, applying
the [public API documentation completion gate](/docs/DOCUMENTATION.md#public-api-documentation-completion-gate)

Contributor setup, the code map, and development checks are documented in the
[repository guide](/docs/REPOSITORY.md). Shared workspace commands run from
[projects/](/projects/), using the pinned Node.js version and pnpm tooling.
Follow the [documentation rules](/docs/DOCUMENTATION.md) when changing documentation

## Provide evidence

Verification must address the behavior changed by the PR. Describe the focused
tests or manual checks performed and their observed results. A checked box or
"tests pass" alone does not establish that the reported problem was fixed

For a bug fix, provide a regression check that fails without the fix and passes
with it where feasible. Explain any missing evidence. Tests must be deterministic.
Timing, machine speed, test order, and shared state must not decide their outcome

Include exact SDK, Node.js, and Effect versions where relevant. Distinguish
in-memory tests from checks against a live Fluxer instance. For recovery,
cancellation, or shutdown changes, check affected failure and cleanup paths as
well as normal operation

Run `pnpm verify:changed` during work and the full relevant checks in the [repository guide](/docs/REPOSITORY.md#development-checks), then review the diff against the [review guide](/REVIEW.md).
Live checks require the designated sandbox and bounded cleanup described in the
[live check guide](/projects/sdk/tests/live/README.md). State checks that could not
run, their concrete blockers, and any remaining uncertainty

Visual changes require clear before/after screenshots. Include a recording when
interaction, motion, or timing matters. Upload PR-only evidence to GitHub rather
than committing it to the repository

Remove credentials and private data from examples, logs, and attachments

## Model-assisted contributions

Model-assisted work is welcome when the contributor takes responsibility for
the submitted change. Review the final diff for unintended changes and unrelated
work. Be prepared to explain the intended behavior, important design choices,
and verification, and to engage with review findings

Model output and model reviews do not establish correctness by themselves

### Allowed models

Contributors without general vouch status may use only the main models in the
[allowed model list](/.github/contribution-policy.json) for PRs and issues. The
main model is the one that did the work in a session. Subagents it starts are
not restricted

An allowed model is eligible, not automatically suitable for every change. A
maintainer decides whether the depth and scope of a contribution fit the model
used, and may ask for it to be rebuilt with another allowed model

A model being replaced can stay accepted until a date recorded in the list, so
work already in progress is not affected by the change

### Disclose models used

Without general vouch status, every PR and issue needs a "Models used" section
with one line per main model:

```text
- Model: (model id) | Harness: (harness)
```

Use the exact model version and the harness that ran it. Do not list subagents.
If no model was used, write `None`

Vouched contributors and maintainers may include the section but are not
required to

A PR or issue from a contributor without general vouch status is closed
automatically when the section is missing or malformed, or names a model that is
not allowed. The closing comment explains the problem. Edit the PR or issue to
correct the section, and it reopens automatically

The check reads what the contributor declares and cannot confirm which model
was used. An inaccurate declaration breaks this policy

### Identify model-written prose

Model-written prose in PR bodies, issue bodies, discussions, comments, or other
public contribution surfaces must include a note with the actual values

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

For multiple models, name each one responsible for the prose

Only human-written text does not need a note, even if a model posts it. This
exception does not remove the PR's requirement to disclose models used where it
applies

Maintainers do not need the note

## Review and reconsideration

Permission to submit a PR is separate from approval to merge it. A PR may be
declined, deferred, or returned for a smaller scope or additional evidence.
Meeting these guidelines does not guarantee review or merging

If a PR is closed for missing permission, scope, evidence, or model disclosure,
address the stated reason and request reconsideration. Do not repeatedly reopen
it without resolving the problem

Repository maintainers can find access and command operation in
[contribution administration](/docs/CONTRIBUTIONS.md)

This is volunteer work. Be patient during the review process
