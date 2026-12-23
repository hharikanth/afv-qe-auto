---
subsystem: afv-qe-auto
package: ".claude"
description: Unattended afv-qe variant that runs identified scenarios on isolated CDP-driven VS Code hosts.
---

# afv-qe-auto

## Dev-Facing Summary

`afv-qe-auto` removes the human from the UI-driving half of `afv-qe`. Scenario
identification, the coverage audit, and the sign-off are `afv-qe`'s and are
reused verbatim; only the install, launch, click, and log-read steps change.
The run has two phases: every question happens up front (access and grants first, then
scenarios, host count, orgs, plan go-ahead); after the go-ahead it is unattended, and
whatever only a person can settle waits for one batch at the end. Several isolated
VS Code hosts run scenarios in parallel, then are torn down, except the single
host holding that batch.

## Architecture

The skill is a thin orchestrator over three dependency-free scripts. `plan.mjs`
holds the decisions (host sizing, placement) as pure functions, `hosts.mjs` owns
process and filesystem lifecycle, and `cdp.mjs` owns the Chrome DevTools
Protocol transport. The decisions are separable so placement can be unit tested
without a browser, and the transport can change without touching policy.

Scenarios are declarative specs run by a deterministic worker, with an agent
fallback only when a step fails. Declarative specs keep runs repeatable and cheap;
the bounded fallback absorbs UI drift without turning every run into free-form
exploration.

### Placement

Hosts are the scarce resource, and each pays a fixed launch-and-connect cost, so
the planner favors few busy hosts over many idle ones. Long scenarios are placed
first and spread by long-count, because the longest queue sets total time and
two long scenarios on one host while another idles is the costliest mistake.
Unpinned short scenarios stay in a shared pool rather than being pre-assigned:
LLM latency is too variable for a static schedule to stay balanced, so idle
hosts pull work instead.

Some scenarios cannot share a host whatever their length: a different org,
model family, or fixture (an npm manifest changes whether the setup gate fires),
and same-session chains. Those are pins, honored before balancing.

### Human-bound work

Anything a person must answer (a consent prompt not covered by a grant, a surface
the agent cannot drive, an org it could not supply) is `PENDING-HUMAN`, and every
such scenario shares one host, queued last. One window to open is a smaller ask
than several, and a scenario that hit a prompt on another host is replayed to the
same prompt there rather than leaving a window stranded. The agent can only record
`PASS`, `FAIL` or `PENDING-HUMAN`; `NOT TESTED` and `INCONCLUSIVE` are a person's
decision on a pending item, so the run never concludes "could not test" on its own.
The up-front permission grants exist to shrink this set: each grant converts a class
of pending prompts into agent-handled ones.

### Verdict

`signoff.mjs` computes the verdict from per-scenario result files with afv-qe's
Step 6 rules, and refuses to produce a postable verdict while any item is pending.
Rules in code cannot drift from the run the way recalled prose does, and result
files on disk let a crashed run resume.

The rendered body is afv-qe's Step 6 block verbatim and the renderer throws on any
missing field, so the post can never drift from the template the gate and reviewers
read. A `FAIL` is retested once after round 1, and the retest outcome replaces
round 1 on the row (round 1 is kept only on the result file): a transient failure
should not poison the verdict, at the cost of hiding flakiness from the post.

### Local VSIX build

The VSIX is always built locally for the host's platform from a detached worktree
pinned to the tested head, never downloaded. A CI artifact can lag a newer push or
target another platform, and the multi-gigabyte download stalls; a local build is
bound to the SHA by construction (HEAD checked before and after) at the cost of a
few minutes per run.

### Host window colour

Every QE host carries a coloured window border and title bar, blue by default, so a
person never types into a driven window. The run asks once (four swatches plus a
free-text box, the most `AskUserQuestion` allows) and an unknown colour name fails
`prepare` instead of silently falling back, which would hide a typo until the window
opened in the wrong colour.

### PR-state guard

afv-qe assumes it is run on an open PR before merge and never reads `state`, `isDraft`
or existing sign-off comments, so a rerun on a merged or already-signed-off PR repeats a
full run and posts a duplicate. The guard is a separate pure function over `gh pr view`
(`pr-state.mjs`) rather than an edit to afv-qe, which stays the human-led source of truth.
It matches the sign-off marker by the head sha, so a sign-off for an older head does not
suppress a rerun after a push. It asks once instead of refusing, since re-verifying a
merged PR is legitimate (a dry run to exercise the skill); only posting is blocked.

### Access preflight

An unattended run needs its access settled before it starts, but asking about access
that already works is the cost the preflight must not add. `permissions.mjs` therefore
reports only what blocks: a deny rule, a missing tool or login, an unwritable run root,
a busy CDP port. An allow rule that is merely absent from settings is not a problem,
because the session may auto-approve it, and driving a dev host over CDP needs no OS
grant at all. The one real question is the set of dev-host consent prompts the run may
approve, asked once as a multi-select, since that is a product decision the machine
cannot infer. A deny rule is the user's explicit block and is never edited by the skill.

### Safety

Teardown is the highest-risk operation because the host runs on the user's own
machine. It only signals a pid whose live command line still names that slot's
profile (guarding pid reuse) and only deletes paths strictly under the run root.
Auto-approval is an explicit allowlist of the exact probe prompts plus the
permissions the user granted up front; a prompt matching neither is never clicked and
becomes a pending item. Grants never cover an org the user did not name or the run
did not provision.

### Tradeoffs

- **Separate skill, not an `--auto` mode in afv-qe:** keeps the human-led flow
  untouched and the large afv-qe file from growing, at the cost of depending on
  afv-qe's step numbering.
- **Single baseline pass, not one per scenario:** the baseline is needed per
  observable, and a dedicated pass before the PR hosts avoids spending a host slot
  on it. Cost: baseline scenarios needing different orgs force a second pass.
- **Human checks batched at the end, on one host, not mid-run:** keeps hosts busy and
  asks the user once. Cost: a defect found late cannot be re-run cheaply, hence the
  human host stays open and pending scenarios are replayed there.
- **Agent scores visual checks from its own screenshots:** afv-qe already accepts an
  agent-inspected screenshot as corroboration, so a visual pass needs no person; the
  human review is optional and an unsure agent records pending rather than a pass.
  Cost: a model's read of a layout can miss what a designer would see.
- **Report only blockers, not unverified rules:** a settings parse cannot see a
  session's effective approval mode, so requiring allow rules produced a wall of
  questions about access that already worked. Cost: a rare mid-run tool prompt, noted in
  the report instead of pre-asked.
- **Same-org hosts use different model families:** spreads provider-side rate
  pressure and doubles as the model-axis coverage.
- **Model-scoped rate limit falls back to another family on the same org:** a 429
  scoped to one model says nothing about the org, so switching family keeps the
  scenario automated without an org switch, which stays never silent. Cost: the
  scenario's model coverage shifts, so the switch is recorded in the observation.
- **Every pending item carries a `pendingReason`:** a fixed enum lets the end-of-run
  batch separate tooling gaps (`native-dialog`, `driver-gap`) from real consent
  prompts, at the cost of the worker classifying each give-up.
- **Contract printed from the validator's consts, narrative split to `report.md`:**
  the agent reads `signoff.mjs contract` first, so the rules it writes to cannot drift
  from the check that gates the post. Cost: the comment stays terse and caveats live in
  a local file the reviewer does not see unless the Verdict note carries them.
- **Golden file plus a template-label sync test against afv-qe:** changing afv-qe's
  Step 6 without updating this skill fails a test instead of silently posting a stale
  shape. Cost: the test is skipped when afv-qe is not checked out beside this skill.

## Gotchas & Constraints

- The extensions dir is shared read-only across hosts; profiles, ports, projects,
  and log dirs never are.
- `/tmp` is a symlink on macOS; workspace files and comparisons use the canonical
  `/private/tmp` path.
- The agent usually runs inside a VS Code extension host, so its shell carries `ELECTRON_RUN_AS_NODE` and `VSCODE_*`; launching with them makes the binary behave as plain Node (`bad option`) or attach to the user's window, so `hosts.mjs` strips them.
- A window reload rotates the log dir, so log offsets are re-marked after any
  reload.
- Stale head policy: a post whose PR head moved since the tested head is refused by
  default; `--override-stale` allows it only when the Verdict line records the move.
- Keys and text reach VS Code through CDP input events only; OS-level input would
  collide with the user's own session.

## Deferred

- Native OS dialogs (e.g. the Export Conversation save dialog) cannot be driven over
  CDP, so such scenarios compile as `last: true` on the human host (SKILL.md Step B).
  Pickup: a product-side test hook or a pre-answer setting that bypasses the dialog.

- Replacing the per-host worker subagents with a single scripted runner once the
  scenario step vocabulary stabilizes. Pickup: when most steps in real runs are
  covered by the declarative vocabulary and agent fallback is rare.
- Windows and Linux launch defaults (`hosts.mjs` defaults to the macOS binary
  path; `--bin` overrides it).
