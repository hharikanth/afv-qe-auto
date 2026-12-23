---
name: afv-qe-auto
description: >-
  Automated variant of afv-qe: reuses its triage to identify the scenarios, asks its up-front
  questions once, then runs unattended on 1-4 isolated VS Code hosts driven over CDP, placing long
  scenarios on separate hosts and short ones in a shared pool. Anything only a person can settle
  waits for one batch at the end, on a single host. Tears the rest down. Use when someone says "automate the qe", "run qe unattended",
  "qe in parallel dev hosts", "afv-qe-auto".
---

# afv-qe-auto — afv-qe with the human UI drive replaced by CDP automation

[`afv-qe`](../afv-qe/SKILL.md) stays the single source for **what to test** and **how to sign off**.
This skill replaces only its human-driven middle (Steps 1-3: install, launch, click, read) with
isolated hosts driven over the Chrome DevTools Protocol. **Two phases:** everything that needs your
answers happens up front (Step 0 access and grants, then Steps A-C: scenarios, host count, orgs, plan go-ahead); after
the go-ahead the run is unattended; the only later contact is one batch of what the agent could not
settle (Step G), handled in a single dev-host window. Read afv-qe's SKILL.md first; this file
says only where it differs. Design rationale lives in [`spec.md`](spec.md).

**Scenarios come from afv-qe, never from this skill.** If afv-qe's triage yields no runtime
surface, stop here and follow afv-qe's non-VSIX track.

## Hard rules

- **CDP and files only.** No `osascript`, CGEvent, cliclick or computer-use: they share the human's mouse and keyboard. Never touch a VS Code you did not launch.
- **Isolation per host:** own `--user-data-dir`, port, project dir, workspace file, log dir. Never reuse the user's profile or extensions dir.
- **Every host window is colour-bordered** (window border plus title bar; blue unless the user picks another colour in Step C) so a person never types into a QE-driven window by mistake; `hosts.mjs prepare --color` writes it into the slot's `settings.json`, so no host launches without it.
- **Approval allowlist** (auto-click allowed): Approve on the `qe-smoke.txt` write probe, Deny on the `echo "qe deny test"` probe, the setup prompt when its command text is exactly `node --version`, `npm --version` or `npm ci --ignore-scripts`, **plus whatever the user grants in Step 0** (the grant list is recorded in `{RUN}/grants.json` and is the only widening). Read the command text before every click and match it against the allowlist and grants; a prompt that matches neither is never clicked.
- **Unmatched prompts and deploy / org-write / consent prompts:** do not click. Stop the task without answering, screenshot the prompt, record the text, mark the scenario `PENDING-HUMAN`, and re-queue it onto the human host (`plan.mjs defer`); there it replays to the prompt and leaves it open for the user. Unattended mode never waits at a prompt and never abandons the other scenarios.
- **The agent never writes `NOT TESTED` or `INCONCLUSIVE`.** Only `PASS`, `FAIL` or `PENDING-HUMAN`; the two softer statuses exist solely as the user's decision on a pending item (Step G). `signoff.mjs` rejects any other agent status.
- **No infinite loops.** Retry budgets below are hard. An exhausted scenario is `FAIL` (the assertion genuinely failed) or `PENDING-HUMAN` (environmental: rate limit, transient LLM error, UI the agent cannot drive), never a pass and never another attempt.
- **Never post to a merged or closed PR.** When Step 0's guard found `merged` or `closed`, Step I runs as a dry run whatever the user chose; only `signed-off` and `draft` may be lifted by the user.
- Sign-off integrity is afv-qe's: record `/tmp/qe-tested-head`; if the PR head moves, abort posting.

## Bound variables

`{RUN}` = `/private/tmp/afv-qe-auto` (canonical path; `/tmp` is a symlink on macOS). Layout: `ext/` shared extensions dir, `vsix/`, `slots/<id>/{profile,project}`, `state/`, `evidence/` (survives teardown). Scripts are in `scripts/`; invoke them as `node .claude/skills/afv-qe-auto/scripts/<name>.mjs`.

| Script | Purpose |
|---|---|
| `pr-state.mjs` | `check --pr N`: flags a merged, closed, draft or already-signed-off-at-this-head PR (exit 3); pure `assess`, tested |
| `build-vsix.mjs` | `build --sha S --root R`: local VSIX for this host's platform from a detached worktree at the tested head, with provenance; `cleanup` removes the worktree; pure helpers tested |
| `permissions.mjs` | `check` (deny rules that block the run + machine probes: tools, `gh` login, run root, CDP ports); read-only, tested |
| `plan.mjs` | `preflight`, `summary` (counts + time per host count), `slots`, `validate` (scenario/coverage gate), `plan` (placement + the single human host), `defer` (re-queue onto the human host); pure, tested |
| `hosts.mjs` | `prepare`, `launch`, `status`, `teardown` (pid-checked, root-confined) |
| `cdp.mjs` | `targets`, `page`, `act`, `type`, `key`, `wtype`, `shot`, `log-mark`, `log-since`, `host-errors` |
| `signoff.mjs` | `contract` (print the Step 6/7 rules), verdict + Step 6 body from `{RUN}/results/*.json`, `report` (run narrative to `report.md`), `post` (Step 7 fail-closed post); refuses to post while any item is pending |

## Step 0 — Access preflight (first, before any other work)

0. **PR-state guard, before anything else.** Run `pr-state.mjs check --pr {PR}`. Exit 0 means an open, non-draft PR with no sign-off at its current head: go on. Exit 3 lists findings (`merged`, `closed`, `draft`, `signed-off`); ask **once** whether to stop, run as a **dry run** (draft only, post nothing, the right choice for a merged or already-signed-off PR), or continue anyway (a draft still being iterated on). A dry run is forced for `merged` and `closed`: those PRs take no new sign-off comment. `afv-qe` itself does not make this check.
Ask only about what is genuinely undecided or blocked; never ask about access that already works. Two parts, at most one question when nothing is wrong:

1. **Consent grants, one multi-select `AskUserQuestion`** ("Which dev-host prompts may the run approve for you?"; the wider the grant, the smaller the end-of-run human batch). Options: (a) file writes and terminal commands the agent's own turns request **inside the throwaway project** (Recommended); (b) deploy / org-write prompts **only against a scratch org this run provisions** (`pnpm test:e2e:provision-afv-org`, needs a cached DevHub); (c) the AFV entitlement recipe on an org the user names (`pnpm test:e2e:apply-afv-perms <org>`); (d) provisioning a scratch org when a fired `org` dimension has fewer than 2 reachable orgs. The setup gate's `node --version` / `npm --version` / `npm ci --ignore-scripts` prompts are already on the hard-rule allowlist and are not asked. If `{RUN}/grants.json` records the same PR, reuse it and say so in the plan; for any other PR ask again. Write `{a,b,c,d,pr}` to `{RUN}/grants.json` with the Write tool (this is also the first real file-write the run does). A grant never covers an org the user did not name or a run did not provision; anything not granted stays a `PENDING-HUMAN` item for Step G.
2. **Access check, no question unless something is blocked.** Run `permissions.mjs check --declined <letters not granted>`. It reports `denied` (a deny rule in user or project settings covers a command or path the run needs) and failed machine probes (a tool not on PATH, `gh` not logged in, VS Code not found, the run root unwritable, a CDP port 9333+ in use). `blocked` empty means say "access OK" in one line and go on. For each blocked item, say what blocks it and the fix, and ask only about that item: a deny rule (name it, ask whether to lift it; the skill never edits a deny rule), a missing tool or login (the user fixes it), a busy port (`hosts.mjs status` shows a stale host to tear down). A blocked `node .../scripts/*` means the run cannot be unattended: stop and say why. Any other blocked item makes the steps that need it `PENDING-HUMAN`.

**Deliberately not asked:** clicking and reading the dev host windows (CDP over localhost, so no macOS Accessibility, Screen Recording or automation permission is involved; each host's readiness gate proves it works), and Claude Code allow rules that are merely absent from settings (the session may auto-approve them, so an absent rule is not a prompt). If a tool call does raise a real prompt mid-run, note it in the report rather than pre-asking every rule.

## Step A — Identify scenarios (afv-qe Step 0, unchanged)

Run afv-qe **Step 0 in full, except its background VSIX download** (the `gh run download` of `vsix-pr{PR}` is skipped; Step D builds the VSIX locally): blast-radius analyzer, `developerChecks[]`, the reconcile against the PR's `QE Checklist`, linked-WI repro, runbook grounding, coverage hints, and the fired `model`/`org`/`deps` dimensions. Developer checks (`skill-eval`, `system-eval`) run exactly as afv-qe says; they need no host.

Output of this step is afv-qe's reconciled scenario list. Do not add or drop items here.

## Step B — Compile scenarios

Turn each reconciled item (author's checklist item, analyzer gap, WI repro, runbook smoke row) into a spec for `plan.mjs`. Write `{RUN}/scenarios.json`:

```json
{ "id": "approval-deny", "class": "M", "baseline": false, "humanVerify": false, "covers": ["author:2"],
  "needs": { "org": "...", "family": "claude", "fixture": "npm", "mutates": true, "freshSession": false, "chain": "stream" },
  "axes": { "model": true, "org": false },
  "steps": ["send mode Chat", "send prompt: Run this in the terminal: echo \"qe deny test\"", "approval card appears -> Deny"],
  "assert": ["log: no tool-execution-started after deny", "UI: agent replied, no hang"] }
```

Classify by cost, from afv-qe's Step 3 probe templates:

| Class | Typical scenarios | Est. |
|---|---|---|
| **S** | activation, palette command, setting toggle, render + screenshot, Copy Diagnostics | ~1 min, no LLM turn |
| **M** | approve/deny funnel, model picker, stream + interrupt + follow-up | 1-4 min, 1-2 turns |
| **L** | Plan -> Approve -> Task Board build, setup gate, multi-task Orchestrate | 10-40 min |

Mapping rules: a scenario that needs a native OS dialog (e.g. the Export Conversation save dialog) cannot be driven over CDP, so it gets `last: true` on the human host; a scenario that ends at a consent prompt (a check-only deploy, an org write) gets `last: true` unless Step 0 grants that prompt class, so it runs after everything else, **on the human host**, and is `PENDING-HUMAN` until the user answers it at the end; the 🧠 badge -> `axes.model`; 🏢 -> `axes.org`; ♻️ steps share one `chain`; 🆕 -> `freshSession`; steps that write files -> `mutates`; 📸 or any subjective check -> `humanVerify` (the agent scores it from its own screenshots; the human host stays open for an optional review, Step G); a before->after observable -> `baseline: true`. `fixture` is `npm` when the scenario needs an npm manifest (this triggers the environment-setup gate), else omitted. Carry the author's inputs verbatim. Put the exact log signatures (`evt=...`) in `assert`, from afv-qe Step 5. Tag every scenario with `covers: [...]` ids for the afv-qe triage items it exercises (`author:<n>`, `analyzer:<bucket>`, `wi:<id>`, `runbook:<row>`).

**Validate before planning:** write the triage item ids to `{RUN}/items.json` and run `plan.mjs validate --scenarios {RUN}/scenarios.json --items {RUN}/items.json --dims <fired dimensions>`. It exits non-zero on a scenario with no steps or no assert, a duplicate id, a triage item no scenario covers, or a fired `model`/`org` dimension with no axis scenario. Fix the scenarios; do not plan around the errors.

## Step C — Plan the hosts (ask, then confirm)

1. `plan.mjs preflight` prints the resource cap (`min(4, RAM/4GB, cores/3)`); `plan.mjs summary --scenarios {RUN}/scenarios.json --orgs a,b --cap <cap>` prints `recommended` (the fewest hosts within ~15% of the fastest) plus `serialMin` and `options[].makespanMin`. **Ask how many hosts in one short `AskUserQuestion`** (header "Hosts"): the question is a single line ("Run on how many hosts?"), with at most three options, each `<N> hosts: ~<makespan> min`: the recommended count first and marked "(Recommended)", then 1 host (the serial time), then the cap if it differs. Nothing else goes in the question: no class breakdown, no per-count table. Add a short note only when an offered count strands a scenario ("2 hosts: 1 scenario cannot run on it"). The user can type any number (clamped to the cap, hard max 4); the full numbers are one `summary` call away if they ask. Never skip the question.
2. Ask which orgs to use (aliases), confirm each with `sf org display --target-org <alias> --json` (print status only, never tokens). Orgs are spread first; hosts on the same org get different model families, so one org's rate limit is not hit by one model alone.
3. **Ask the host window colour in one `AskUserQuestion`** (header "Host colour", question "Which colour should the QE dev-host windows be bordered with?", no colours in the question text). `AskUserQuestion` shows at most 4 options before its automatic "Other" text box, so the options are exactly the palette, each label led by its emoji and hex: "🔵 Blue #1F6FEB (Recommended)", "🟣 Purple #B39DDB", "🟢 Green #1E7B34", "🟠 Orange #D35400". The "Other" box takes a `#rrggbb` hex for anything else. Keep the options in step with `QE_PALETTE` in `hosts.mjs`. Pass the answer as `--color` (the name or hex, without the emoji); `resolveColor` rejects a typo, so re-ask rather than guess. Default to blue when the user skips it.
4. **Grants were settled in Step 0** (`{RUN}/grants.json`) and access was checked there. Do not ask again here; if the compiled scenarios need a grant the user declined (for example a deploy scenario with grant (b) declined), say so in the plan so it is visibly left for Step G.
5. `plan.mjs slots --hosts N --orgs a,b` -> slots; `plan.mjs plan --scenarios ... --slots ...` -> placement, saved to `{RUN}/plan.json`.
6. **Show the plan once**: per host queue and estimate, the shared pool, stranded scenarios (no compatible slot: report, don't force), projected makespan (default wall-clock cap 90 min), baseline pass, the granted permissions and any declined or ungranted rule that will leave work pending, **the one human host and which scenarios will wait there** (`humanHost`, `humanConflicts`), and what will be left for the end-of-run batch. Get an explicit go-ahead; this is the last time the run asks before it finishes.

Placement rules (implemented in `plan.mjs`): **every human-bound scenario (`last` consent prompts and `humanVerify` visual reviews) shares one host**, chosen as the slot compatible with the most of them, queued last so the host does its automated work first and then stays open; a human unit that host cannot satisfy is reported in `humanConflicts`, never split across windows. Long scenarios (>= 8 min) are placed first, each on the compatible host with the fewest long units, so long work is never stacked while a host is idle; pinned short scenarios go to their least-loaded compatible host; unpinned short ones stay in a **pool** that any idle host pulls from; mutating scenarios sort last within a queue; `chain`ed scenarios stay together in order.

## Step D — Provision

1. **Build locally, head-pinned. Never download a CI artifact.** Write the tested head to `/tmp/qe-tested-head`, then run `node .claude/skills/afv-qe-auto/scripts/build-vsix.mjs build --sha $(cat /tmp/qe-tested-head) --root {RUN}` from the repo (add `--ref refs/pull/{PR}/head` for a fork PR). It fetches the SHA, creates a detached worktree at `{RUN}/build/checkout`, verifies `HEAD` equals the SHA before and after the build, runs `pnpm install --frozen-lockfile` and `pnpm vsix` (this host's platform only, not `vsix:all`), requires exactly one VSIX named for this host's target, and copies it to `{RUN}/vsix/` with a `PROVENANCE.json` (sha, target, sha256). A non-zero exit means no VSIX: stop and report; never fall back to a downloaded artifact. A local build is reported as `(local build)` in the Environment line, as afv-qe does for its own fallback.
2. **Install once** into the shared dir. The VSIX declares `extensionDependencies` (read them with `unzip -p "$VSIX" extension/package.json`; do not hardcode them), and a fresh dir has none, so AFV would never activate. Install each dependency from the Marketplace first, then the VSIX: `code --extensions-dir {RUN}/ext --install-extension <dep>` per dependency, then `code --extensions-dir {RUN}/ext --install-extension "$VSIX" --force`. Also install the Salesforce Extension Pack (`salesforce.salesforcedx-vscode`): the setup gate's first step stays "Not ready" without it. This never touches the user's own extensions. A teardown with no `--keep` deletes `ext/` and `vsix/`, so a later run rebuilds and reinstalls.
3. **Baseline pass, once, before the PR hosts** (only if some scenario has `baseline: true`): install the released Marketplace build into a *separate* `{RUN}/ext-base`, prepare/launch one throwaway slot on it, run only the baseline scenarios sequentially, snapshot `afv.log` to `{RUN}/evidence/log-before`, tear that host down. It never occupies a PR host slot. A second baseline pass is needed only if two baseline scenarios need different orgs or models.
4. **Org preflight, per org, before launching** (no prompts): `sf org display --target-org <alias> --json` must show a connected org (print status only). An org lacking the AFV entitlement gets the recipe if Step 0 granted (c); a fired `org` dimension with fewer than 2 reachable orgs gets a provisioned scratch if Step 0 granted (d). Whatever still cannot be satisfied becomes a `PENDING-HUMAN` item ("org needed: <shape>"), not `NOT TESTED`; the user supplies or declines it in Step G.
5. **Per slot:** `hosts.mjs prepare --root {RUN} --slot A --org <alias> [--npm] [--orchestrate] [--verify] --color <colour>`, then `hosts.mjs launch --root {RUN} --slot A --port 933N --ext-dir {RUN}/ext`. Ports are `9333+index`. Prepare/launch slots in parallel.
6. **Readiness gate per host** (`cdp.mjs`), in this order, verified live: (a) dismiss the two first-run modals with `page` (click "Continue without Signing In", then "Get Started"); (b) accept workspace trust: click the "Manage" link in the Restricted Mode banner, then the "Trust" button (Restricted Mode blocks AFV); press Escape to close the trust editor; (c) open the "Agentforce Vibes" activity-bar item and confirm the setup checklist is all Ready; (d) confirm the sidebar webview exists (`targets`), confirm `afv.log` is growing (`log-mark`), set the host's model: click the composer's model button, read the options (the dropdown lists the org's models), pick the first `claude`-id model for family `claude` and a non-`claude` model for `mastra`; record the chosen ids (when the picked model is rate limited, Step E's model-scoped fallback switches family on the same org, never org); (e) run `cdp.mjs host-errors --profile <slot profile>`: a fresh `[error]` at activation fails the host (afv-qe's "activation errors -> FAIL fast"), so record `activation: FAIL` and stop that host's scenarios. A host that fails readiness after one relaunch is quarantined (circuit breaker); its scenarios go to `redistribute`, and what it alone could run becomes `PENDING-HUMAN`.

## Step E — Run

Spawn **one worker subagent per host** with a self-contained brief: port, slot dir, log profile, org, model, its queue, the pool protocol (when its queue empties it takes the next pool unit; the lead hands units out, so two hosts never claim one), the hard rules above, `{RUN}/grants.json`, and the report format. **No worker asks the user anything**; a worker that cannot proceed records `PENDING-HUMAN` and moves on. The lead monitors, hands out pool units, and applies circuit-breaker redistribution (`redistribute` in `plan.mjs`). Never describe a worker's result before its report arrives.

**Per scenario, the worker:**

1. `cdp.mjs log-mark` -> offset. Apply `freshSession`: reload the window (the log dir rotates; re-mark).
2. Execute `steps` through `cdp.mjs`. Check the send-mode button (`Send mode: <Chat|Plan|Orchestrate>`) **before** sending a prompt; a prompt in the wrong mode triggers approval cards. Re-find DOM nodes on every call; click with `el.click()` by `aria-label` or `innerText`. Poll in loops under ~4 min per command; the UI lags the log by seconds.
3. Evaluate `assert`: `cdp.mjs log-since --file F --from N --grep RE` for log signatures (🔬 mechanism checks), DOM reads for UI, `shot` for screenshots saved into `{RUN}/evidence/<id>/`.
4. Result per scenario, written to `{RUN}/results/<id>.json` as `{id, surface, risk, status, pendingReason, observation, evidence:{log,trace,screenshot}, visual}` (`pendingReason` is required on every `PENDING-HUMAN` and is one of `consent-prompt`, `native-dialog`, `rate-limit`, `transient-llm`, `driver-gap`, `org-needed`, `time-budget`; `signoff.mjs` rejects a pending result without one) so a crash can resume from disk: `PASS`, `FAIL` (assertion genuinely failed), or `PENDING-HUMAN` (consent prompt not granted, environmental budget exhausted, a surface the agent cannot drive). For a visual or subjective check the agent **inspects its own screenshots** (narrow sidebar width, light and dark theme when the change is visual), records `PASS` or `FAIL` with the image paths, and flags it `humanVerify`; if it is unsure it records `PENDING-HUMAN`, never a confident pass.
5. A `PENDING-HUMAN` result from a non-human host is re-queued: `plan.mjs defer --plan {RUN}/plan.json --scenarios {RUN}/scenarios.json --id <id>`. It reruns from its first step on the human host after that host's other work and stops at the prompt, leaving it for Step G.

**Retry and fallback budgets (hard):**

| Situation | Budget |
|---|---|
| Transient LLM error ("No response from API", ECONNRESET) | click "Try again" at most 2 times, then `PENDING-HUMAN` (environmental, not a product failure) |
| A step's scripted action fails | agent fallback: 1 diagnosis (read DOM/screenshot) + 1 alternative attempt, then `PENDING-HUMAN` (the agent could not drive the UI; it is not evidence the product is broken) |
| Scenario time | 2x its estimate, capped per class (S 5, M 12, L 60 min); expiry is `PENDING-HUMAN` unless the assertion had already failed |
| Run wall-clock | 90 min default (set in the plan) |
| Host health | 2 consecutive environmental aborts quarantine the host; its queue is redistributed or marked stranded |
| 429 / daily free-tier limit scoped to one model (not the org) | switch that host to another model family available on the same org, record the switch in the result observation, re-run the affected scenario from its first step; only if no other model is usable is it `PENDING-HUMAN` (`rate-limit`) |
| Rate limit forcing an org switch | note it in the report; never switch orgs silently; if no compatible org remains the scenario is `PENDING-HUMAN` (`rate-limit`) |

Stopping a task whose setup prompt is open retires the prompt and cancels the plan; use Resume afterwards, and report it.

**Round 2 — retest every `FAIL`, once, after round 1 settles.** When every scenario has a result (each worker queue and the pool empty), the lead runs `signoff.mjs --results <(jq -s . {RUN}/results/*.json) --retest-list yes` and re-queues each listed id onto the host that ran it, in a **fresh session** (reload the window, re-mark the log), from its first step, with the same assertions. Only `FAIL` is retested; `PENDING-HUMAN` is environmental or a person's call and is never retried. The retest is one attempt, not a loop, and counts against no round 1 budget. The retest outcome **replaces** round 1 on the row: the worker writes the new result file, then the lead merges with `applyRetest` so round 1 survives in `round1` for the audit trail but never appears in the post. A scenario that fails again is a confirmed `FAIL`. A scenario that has `round1` set is never listed again, so the loop cannot repeat.

## Step F — Cross-check and merge evidence

Back on the lead: snapshot each host's `afv.log` to `{RUN}/evidence/log-after-<slot>`, run `cdp.mjs host-errors` for each slot (the unattended "console clean" check; record `consoleClean`), then run **afv-qe Step 5** (WARN/ERROR counts, turn started/completed parity, before->after diff against `log-before`, the WI symptom "gone" assertion). Keep afv-qe's rule that an unreproduced baseline is `INCONCLUSIVE`, never "the fix does nothing".

## Step G — One human batch, at the end, on one host

Nothing interrupts the run. After every scenario settles, list **once** (one message, one `AskUserQuestion` where it fits) only what the agent could not settle, all of it in the **human host** window (say its port and slot):

1. **Must decide** — every `PENDING-HUMAN` item, **grouped by its `pendingReason`** (the `pendingByCause` field of `signoff.mjs` output; `formatPending` renders it) so tooling gaps (`native-dialog`, `driver-gap`) read differently from real `consent-prompt` items: the consent prompt text and screenshot (the scenario is already replayed to that prompt on the human host, so the user clicks there), an environmental budget that ran out, a surface the agent could not drive, an org or OS the run could not supply ("provide an org of this shape, or decline"). Record the user's answer as `decision` in `{RUN}/results/<id>.json`: `PASS`, `FAIL`, `NOT TESTED` or `INCONCLUSIVE`. Only the user's answer may produce the last two.
2. **Optional review** — every `humanVerify` item the agent already scored from its own screenshots, with the paths. A reviewer disagreeing flips it to `FAIL` with `decision`; staying silent keeps the agent's verdict.
3. **GUS write-back** — the `gus-qe-signoff.mjs` preview, only on a `pass`/`warn` verdict (afv-qe's rule; never auto-confirmed).

Only the human host stays open; every other host is already down. When the user finishes (or declines the batch), tear it down too.

## Step H — Teardown (always)

Run `build-vsix.mjs cleanup --root {RUN}` to remove the build worktree, then `hosts.mjs teardown --root {RUN} --keep <the human host slot, if any>` on every exit path: success, failure, abort, wall-clock expiry. It kills only pids whose command line still names that slot's profile, deletes only paths strictly under `{RUN}`, and leaves `evidence/`. After the Step G answers, run it again with no `--keep`. If teardown reports a process that would not die, tell the user its port and pid instead of force-killing anything else.

## Step I — Sign-off

**Dry run (`--dry-run`, the user says "dry run", or Step 0 found the PR merged or closed):** run `signoff.mjs post --dry-run` (it drafts `/tmp/qe-signoff.md` and posts nothing), do **not** run the status poll or the GUS write-back, and state "dry run — nothing posted". Posting requires the user to lift the dry run.

0. **First action: run `node .claude/skills/afv-qe-auto/scripts/signoff.mjs contract`** and read it. It prints the Step 6/7 body shape, field caps, banned narrative, allowed Verdict forms and the stale-head policy from the same consts the validator uses, so write the body to that, not from memory.
1. Write `{RUN}/ctx.json` with every field of afv-qe's Step 6 Manual-QE block: `head`, `title`, `pr`, `idealEnv`, `timeMin`, `activation` (`PASS`|`FAIL`), `consoleClean` (boolean), `logs` (`warnError`, `teardownFailures`, `started`, `completed`, `full`), `beforeAfter`, `baselineSkipped`, `linkedWi`, `regressionGuard`, `coverage` (`models`, `orgs`, `runtime`), `environment` (the one-line string from afv-qe Step 6's command), plus `axes` for the verdict rules. `environment`, `regressionGuard` and `beforeAfter` are template content only: one line, capped, no run narrative. Run `signoff.mjs --results <(jq -s . {RUN}/results/*.json) --ctx {RUN}/ctx.json --body /tmp/qe-body.md`; it renders **afv-qe Step 6 line for line** and refuses (non-zero, no body) when any field is missing or not template content.
2. **`undecided` (exit 2)** means pending items remain: do not post. Hold the draft, say what is waiting, and finish Step G first. A run the user walked away from ends here with the draft and the pending list; it never posts a guessed verdict.
3. Write the run narrative with `signoff.mjs report --results <(jq -s . {RUN}/results/*.json) --ctx {RUN}/ctx.json --out {RUN}/report.md`: moved head, re-scores and decisions (`decisionNote`), rate-limit and model switches, retries, pending groups, hosts and ports. Optional inputs it reads: `ctx.movedHead` (`tested`, `current`), `ctx.run.hosts`, and per result `decisionNote`, `retries`, `switches`, `host`.
4. On `pass`/`warn`/`block`, post with `signoff.mjs post --body /tmp/qe-body.md --verdict <pass|warn|block> --pr {PR}`: it runs afv-qe Step 7's fail-closed checks, builds the marker, auto-posts (afv-qe does not ask first) and polls the gate. Never hand-build a marker or run `gh pr comment` yourself. A moved PR head is refused; only `--override-stale` posts it, and the Verdict line must then say `head moved` with both short shas.
5. A pending item's `pendingReason` rides on its row in the body and on the `UNDECIDED` verdict line (grouped by cause), so the draft shows why each item waits.
6. The posted body is **exactly** afv-qe's Step 6 shape: no added header wording, no automation line, no tags on rows. Caveats go in `{RUN}/report.md` and the one short Verdict note clause, nowhere else; hosts, ports, retries and org switches live in `report.md` and `{RUN}/evidence/`, never in the comment.

## Known fixture traps

- A `packageManager` pin that does not match the installed npm fails setup; `prepare` writes no pin. After changing a fixture, create a *new* plan (a worktree snapshot keeps the old pin).
- A project with an npm manifest triggers the setup gate; one without avoids it. Match the scenario's `fixture` need.
- Code Analyzer can block build tasks (`repair_tool_denied`) in a project without `code-analyzer.yml`; cause unconfirmed, so report it rather than working around it silently.
