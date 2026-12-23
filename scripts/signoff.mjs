#!/usr/bin/env node
// @ts-check
// Deterministic verdict + afv-qe Step 6 body from per-scenario results, so the sign-off rules are code, not recall. See SKILL.md Step I.
// Dependency-free. `post` runs afv-qe Step 7's fail-closed checks and builds the marker itself.
//
// Usage:
//   signoff.mjs --results results.json --ctx ctx.json [--body /tmp/qe-body.md]   # prints {verdict, ready, reasons, pending}
//   signoff.mjs --results results.json --retest-list yes                           # ids of round 1 FAILs still to retest
//   signoff.mjs contract                                                           # prints the Step 6/7 contract and validation rules
//   signoff.mjs report --results results.json --ctx ctx.json --out {RUN}/report.md  # run narrative that stays out of the comment
//   signoff.mjs post --body /tmp/qe-body.md --verdict pass|warn|block --pr N [--override-stale] [--dry-run] [--comment-id ID]
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "./cdp.mjs"

/** The agent may only report these; NOT TESTED / INCONCLUSIVE exist solely as a person's decision on a pending item. */
export const AGENT_STATUSES = ["PASS", "FAIL", "PENDING-HUMAN"]
export const HUMAN_DECISIONS = ["PASS", "FAIL", "NOT TESTED", "INCONCLUSIVE"]
const PENDING = "PENDING-HUMAN"

/** Why an item awaits a person; tooling gaps (native-dialog, driver-gap) stay distinct from real consent prompts. */
export const PENDING_REASON = /** @type {const} */ ({
	"consent-prompt": "consent prompt",
	"native-dialog": "native OS dialog",
	"rate-limit": "rate limit",
	"transient-llm": "transient LLM error",
	"driver-gap": "UI the agent cannot drive",
	"org-needed": "org needed",
	"time-budget": "time budget exhausted",
})
export const PENDING_REASONS = Object.keys(PENDING_REASON)

/**
 * @typedef {object} Result
 * @property {string} id
 * @property {string} surface
 * @property {"HIGH" | "MED" | "LOW"} risk
 * @property {string} status one of AGENT_STATUSES
 * @property {string} [pendingReason] required on PENDING-HUMAN; one of PENDING_REASONS
 * @property {string} [decision] a person's call on a PENDING-HUMAN item; one of HUMAN_DECISIONS
 * @property {string} [observation]
 * @property {{ log?: string, trace?: string, screenshot?: string }} [evidence]
 * @property {boolean} [visual] a screenshot the agent inspected corroborates it when the log cannot
 */

/** The status that counts: a person's decision replaces PENDING-HUMAN, nothing else. @param {Result} r */
export const effective = (r) => (r.status === PENDING ? (r.decision ?? PENDING) : r.status)

/** Schema gate: reject an agent-written NOT TESTED / INCONCLUSIVE, a decision on a non-pending item and a pending item with no valid cause. @param {Result[]} results */
export function checkResults(results) {
	/** @type {string[]} */
	const errors = []
	for (const r of results) {
		if (!AGENT_STATUSES.includes(r.status))
			errors.push(`${r.id}: status "${r.status}" not allowed; only a person may decide NOT TESTED / INCONCLUSIVE`)
		if (r.status === PENDING && !PENDING_REASONS.includes(String(r.pendingReason)))
			errors.push(`${r.id}: PENDING-HUMAN needs a pendingReason, one of ${PENDING_REASONS.join("|")}`)
		if (r.decision !== undefined && r.status !== PENDING) errors.push(`${r.id}: decision set on a non-pending result`)
		if (r.decision !== undefined && !HUMAN_DECISIONS.includes(r.decision))
			errors.push(`${r.id}: decision "${r.decision}" not one of ${HUMAN_DECISIONS.join("|")}`)
	}
	return errors
}

/** Items still awaiting a person, grouped by cause. @param {Result[]} results @returns {Record<string, string[]>} */
export function pendingByCause(results) {
	/** @type {Record<string, string[]>} */
	const groups = {}
	for (const r of results.filter((x) => effective(x) === PENDING)) (groups[String(r.pendingReason)] ??= []).push(r.id)
	return groups
}

/** One line per cause for the Step G batch and the undecided verdict. @param {Record<string, string[]>} groups */
export const formatPending = (groups) =>
	Object.entries(groups)
		.map(([cause, ids]) => `${PENDING_REASON[/** @type {keyof typeof PENDING_REASON} */ (cause)] ?? cause} (${cause}): ${ids.join(", ")}`)
		.join("; ")

/** A PASS the log does not corroborate is warn at best; a visual surface may lean on an inspected screenshot instead. @param {Result} r */
export const corroborated = (r) => !!(r.evidence?.log || r.evidence?.trace || (r.visual && r.evidence?.screenshot))

/**
 * @typedef {object} Ctx
 * @property {"PASS" | "FAIL"} [activation]
 * @property {boolean} [consoleClean]
 * @property {{ warnError?: number, warnErrorExplained?: boolean, teardownFailures?: number, started?: number, completed?: number, full?: boolean }} [logs]
 * @property {{ model?: { fired: boolean, harnesses: string[] }, org?: { fired: boolean, orgs: string[] } }} [axes]
 */

/** Per-surface findings: a failed HIGH blocks, other failures and decided gaps warn, an uncorroborated PASS warns. @param {Result[]} results */
function surfaceReasons(results) {
	/** @type {{ block: string[], warn: string[] }} */
	const out = { block: [], warn: [] }
	for (const r of results) {
		const e = effective(r)
		if (e === "FAIL")
			(r.risk === "HIGH" ? out.block : out.warn).push(`${r.surface}: FAIL${r.risk === "HIGH" ? " (HIGH surface)" : ""}`)
		else if (e === "NOT TESTED" || e === "INCONCLUSIVE") out.warn.push(`${r.surface}: ${e} (decided by a person)`)
		else if (e === "PASS" && !corroborated(r)) out.warn.push(`${r.surface}: PASS with no log or screenshot evidence`)
	}
	return out
}

/** Whole-run findings from the log, console and axis facts the lead collected. @param {Ctx} ctx */
function contextWarnings(ctx) {
	/** @type {string[]} */
	const warn = []
	const l = ctx.logs
	if (ctx.consoleClean === false) warn.push("console errors during the run")
	if (l?.warnError && !l.warnErrorExplained) warn.push(`${l.warnError} WARN/ERROR in afv.log not explained`)
	if (l?.started !== undefined && l.started !== l.completed) warn.push(`turns started ${l.started} != completed ${l.completed}`)
	if (l?.full === false) warn.push("afv.log is partial (logging enabled late)")
	const m = ctx.axes?.model
	if (m?.fired && new Set(m.harnesses).size < 2) warn.push("model dimension fired but fewer than 2 harnesses exercised")
	const o = ctx.axes?.org
	if (o?.fired && new Set(o.orgs).size < 2) warn.push("org dimension fired but fewer than 2 orgs exercised")
	return warn
}

/** @param {string[]} block @param {string[]} warn */
function classify(block, warn) {
	if (block.length) return /** @type {const} */ ("block")
	return warn.length ? /** @type {const} */ ("warn") : /** @type {const} */ ("pass")
}

/** @param {Result[]} results @param {Ctx} [ctx] */
export function verdict(results, ctx = {}) {
	const errors = checkResults(results)
	if (errors.length) return { verdict: /** @type {const} */ ("invalid"), ready: false, reasons: errors, pending: [], pendingByCause: {} }
	const pending = results.filter((r) => effective(r) === PENDING).map((r) => r.id)
	const found = surfaceReasons(results)
	if (ctx.activation === "FAIL") found.block.unshift("activation failed")
	found.warn.push(...contextWarnings(ctx))
	const provisional = classify(found.block, found.warn)
	return {
		verdict: pending.length ? /** @type {const} */ ("undecided") : provisional,
		ready: pending.length === 0,
		reasons: [...found.block, ...found.warn],
		pending,
		pendingByCause: pendingByCause(results),
		provisional,
	}
}

const ICON = { pass: "✅ OK to approve", warn: "⚠️ approve with note", block: "❌ do not approve" }

/** Round 1 FAILs that have not been retested yet; PENDING-HUMAN is environmental or a person's call, never retested. @param {Result[]} results */
export const retestCandidates = (results) => results.filter((r) => r.status === "FAIL" && !r.round1).map((r) => r.id)

/** The retest outcome replaces round 1 on the row; round 1 stays on the result file for the audit trail, never in the post. @param {Result} first @param {Result} second @returns {Result} */
export const applyRetest = (first, second) => ({
	...second,
	id: first.id,
	round1: { status: first.status, observation: first.observation, evidence: first.evidence },
})

/** Evidence renders as event names or relative file names; an absolute or home-relative path collapses to its file name. @param {string} text */
export const evidenceRef = (text) =>
	text
		.split(/\s+/)
		.map((t) => (/^(?:\/|~\/|\.\.?\/|[A-Za-z]:[\\/])/.test(t) ? (t.split(/[\\/]/).filter(Boolean).pop() ?? t) : t))
		.join(" ")

/** afv-qe Step 6 Manual-QE rows, verbatim shape. @param {Result[]} results */
export function renderSurfaces(results) {
	return results
		.map((r) => {
			const ev = r.evidence ?? {}
			const proof =
				[ev.log, ev.trace, ev.screenshot && `screenshot ${ev.screenshot} (agent-inspected)`]
					.filter(Boolean)
					.map((x) => evidenceRef(String(x)))
					.join(" · ") || "none"
			const cause = effective(r) === PENDING ? ` — pending: ${r.pendingReason}` : ""
			return `- [${effective(r)}] ${r.surface} — ${r.observation ?? ""}${cause} — evidence: ${proof}`
		})
		.join("\n")
}

/** Every Step 6 line the lead must supply; the body refuses to render with any missing so it never drifts from afv-qe's template. */
const REQUIRED_CTX = [
	"head",
	"title",
	"pr",
	"idealEnv",
	"timeMin",
	"activation",
	"logs",
	"beforeAfter",
	"baselineSkipped",
	"linkedWi",
	"regressionGuard",
	"coverage",
	"environment",
]

const LOG_FIELDS = ["warnError", "teardownFailures", "started", "completed", "full"]

/** @param {Ctx & Record<string, any>} ctx @returns {string[]} */
export const missingCtx = (ctx) => [
	...REQUIRED_CTX.filter((k) => ctx[k] === undefined || ctx[k] === ""),
	...(typeof ctx.consoleClean === "boolean" ? [] : ["consoleClean"]),
	...(ctx.coverage?.models && ctx.coverage?.orgs && ctx.coverage?.runtime ? [] : ["coverage.{models,orgs,runtime}"]),
	...(LOG_FIELDS.every((k) => ctx.logs?.[k] !== undefined) ? [] : [`logs.{${LOG_FIELDS.join(",")}}`]),
]

const status = (/** @type {boolean} */ ok) => (ok ? "PASS" : "FAIL")

/** Template-only ctx fields: one line, within cap, no narrative; the rest of the run goes to report.md. @param {Record<string, any>} ctx */
export function templateFieldErrors(ctx) {
	/** @type {string[]} */
	const errors = []
	for (const k of /** @type {const} */ (["environment", "regressionGuard", "beforeAfter"])) {
		const v = String(ctx[k])
		if (/[\r\n]/.test(v)) errors.push(`ctx.${k} must be one line; run narrative belongs in report.md`)
		if (v.length > FIELD_CAPS[k]) errors.push(`ctx.${k} is ${v.length} chars, cap ${FIELD_CAPS[k]}; move detail to report.md`)
		for (const p of NARRATIVE_PHRASES) if (v.toLowerCase().includes(p)) errors.push(`ctx.${k} carries run narrative "${p}"; move it to report.md`)
	}
	return errors
}

/** afv-qe Step 6 Manual-QE block, line for line; throws on a missing field so a partial body never posts. @param {Result[]} results @param {Ctx & Record<string, any>} ctx */
export function renderBody(results, ctx) {
	const missing = missingCtx(ctx)
	if (missing.length) throw new Error(`sign-off ctx is missing: ${[...new Set(missing)].join(", ")}`)
	const bad = templateFieldErrors(ctx)
	if (bad.length) throw new Error(`sign-off ctx is not template content:\n${bad.join("\n")}`)
	const v = verdict(results, ctx)
	const line =
		v.verdict === "undecided" || v.verdict === "invalid"
			? `UNDECIDED — pending items${Object.keys(v.pendingByCause).length ? ` — ${formatPending(v.pendingByCause)}` : ""}`
			: `${ICON[v.verdict]}${v.reasons.length ? `: ${v.reasons.join("; ")}` : ""}`
	const l = ctx.logs
	const body = [
		`QE manual validation — PR (item ${ctx.pr}) "${ctx.title}"`,
		`VSIX built from head ${ctx.head}  ·  Ideal env: ${ctx.idealEnv}  ·  Time: ~${ctx.timeMin} min`,
		"",
		"Risky surfaces tested:",
		renderSurfaces(results),
		"",
		`Activation: [${ctx.activation}]   Console clean: [${status(ctx.consoleClean)}]`,
		`Logs: ${l.warnError} WARN/ERROR · teardown-failure: ${l.teardownFailures || "none"} · turns: ${l.started}/${l.completed} · ${l.full ? "full" : "partial (logging enabled late)"}`,
		`Before→after: ${ctx.beforeAfter}`,
		`Baseline skipped?: ${ctx.baselineSkipped}`,
		`Linked WI: ${ctx.linkedWi}`,
		`Regression-guard: ${ctx.regressionGuard}`,
		"",
		`Verdict: ${line}`,
		"",
		`Coverage — Model(s): ${ctx.coverage.models}  ·  Org(s): ${ctx.coverage.orgs}  ·  Runtime: ${ctx.coverage.runtime}`,
		`Environment — ${ctx.environment}`,
	].join("\n")
	const errors = v.ready ? validateBody(body) : []
	if (errors.length) throw new Error(`sign-off body is not the Step 6 shape:\n${errors.join("\n")}`)
	return body
}

export const VERDICTS = /** @type {const} */ (["pass", "warn", "block"])
const ROW_STATUSES = ["PASS", "FAIL", "NOT TESTED", "INCONCLUSIVE"]
const SHA = "[0-9a-f]{7,40}"
const escapeRe = (/** @type {string} */ x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Per-field free-text length caps; a longer field is run narrative that belongs outside the comment. */
export const FIELD_CAPS = /** @type {const} */ ({
	title: 120,
	cut: 80,
	idealEnv: 80,
	surface: 80,
	observation: 240,
	evidence: 200,
	beforeAfter: 300,
	baselineSkipped: 200,
	linkedWi: 200,
	regressionGuard: 200,
	verdictNote: 400,
	models: 160,
	orgs: 120,
	environment: 220,
})

/** Run-narrative phrases; allowed only inside the Verdict approve-with-note clause. */
export const NARRATIVE_PHRASES = ["re-scored", "round 1", "user's direction", "not re-tested"]

/** Content that never belongs in the posted body; `narrative` rules are lifted inside the Verdict note. */
const BANNED = [
	{ rule: "local /private/tmp path", re: /\/private\/tmp/ },
	{ rule: "local /tmp/ path", re: /\/tmp\// },
	{ rule: "the token decisionNote", re: /decisionNote/ },
	...NARRATIVE_PHRASES.map((p) => ({
		rule: `run narrative "${p}"`,
		re: new RegExp(escapeRe(p).replace(/'/g, "['’]").replace(/-/g, "-?"), "i"),
		narrative: true,
	})),
]

const VERDICT_RE = new RegExp(
	`^Verdict: (?:${escapeRe(ICON.pass)}(?: \\(head moved: tested ${SHA}, now ${SHA}\\))?|${escapeRe(ICON.warn)}: (.+)|${escapeRe(ICON.block)}: (.+))$`,
)

/**
 * One slot per Step 6 line; `fields` names each capture group's cap (null = uncapped).
 * @typedef {{ key: string, template: string, re: RegExp | null, fields?: (keyof typeof FIELD_CAPS | null)[], rows?: boolean }} Slot
 */

/** @type {Slot[]} */
export const SHAPE = [
	{
		key: "header",
		template: 'QE manual validation — PR (item N) "<title>"  |  QE stable-cut validation — cut <PREV_TAG>→<version>',
		re: /^QE (?:manual validation — PR \(item [^)]+\) "(.+)"|stable-cut validation — cut (.+))$/,
		fields: ["title", "cut"],
	},
	{
		key: "vsix",
		template: 'VSIX built from head <sha>  ·  Ideal env: <os + setup, or "any">  ·  Time: ~<mins> min',
		re: new RegExp(`^VSIX built from head (${SHA})  ·  Ideal env: (.+)  ·  Time: ~(\\d+) min$`, "i"),
		fields: [null, "idealEnv", null],
	},
	{ key: "blank1", template: "", re: null },
	{ key: "risky", template: "Risky surfaces tested:", re: /^Risky surfaces tested:$/ },
	{
		key: "rows",
		template: `- [${ROW_STATUSES.join("|")}] <surface> — <observation> — evidence: <events / evidence file names · or "none">`,
		re: new RegExp(`^- \\[(${ROW_STATUSES.join("|")})\\] (.+?) — (.+) — evidence: (.+)$`),
		fields: [null, "surface", "observation", "evidence"],
		rows: true,
	},
	{ key: "blank2", template: "", re: null },
	{
		key: "activation",
		template: "Activation: [PASS|FAIL]   Console clean: [PASS|FAIL]",
		re: /^Activation: \[(?:PASS|FAIL)\]   Console clean: \[(?:PASS|FAIL)\]$/,
	},
	{
		key: "logs",
		template: "Logs: <N> WARN/ERROR · teardown-failure: <none|N> · turns: <started>/<completed> · <full|partial (logging enabled late)>",
		re: /^Logs: \d+ WARN\/ERROR · teardown-failure: (?:none|\d+) · turns: \d+\/\d+ · (?:full|partial \(logging enabled late\))$/,
	},
	{ key: "beforeAfter", template: "Before→after: <the confirming delta>", re: /^Before→after: (.+)$/, fields: ["beforeAfter"] },
	{ key: "baseline", template: "Baseline skipped?: <none · or the kind skipped + why>", re: /^Baseline skipped\?: (.+)$/, fields: ["baselineSkipped"] },
	{ key: "linkedWi", template: 'Linked WI: <W-XXXXXXXX — … · or "none">', re: /^Linked WI: (.+)$/, fields: ["linkedWi"] },
	{ key: "regressionGuard", template: "Regression-guard: <add <unit|e2e|story> for X · or none>", re: /^Regression-guard: (.+)$/, fields: ["regressionGuard"] },
	{ key: "blank3", template: "", re: null },
	{
		key: "verdict",
		template: `Verdict: ${ICON.pass}  |  ${ICON.warn}: <note>  |  ${ICON.block}: <blocking issue>`,
		re: VERDICT_RE,
		fields: ["verdictNote", "verdictNote"],
	},
	{ key: "blank4", template: "", re: null },
	{
		key: "coverage",
		template: "Coverage — Model(s): <id → mastra|claude, …>  ·  Org(s): <type/env · entitled?>  ·  Runtime: <salesforce|llmExpress>",
		re: /^Coverage — Model\(s\): (.+)  ·  Org\(s\): (.+)  ·  Runtime: (?:salesforce|llmExpress)$/,
		fields: ["models", "orgs"],
	},
	{ key: "environment", template: "Environment — <VSIX version (target) sha256 … · IDE · OS>", re: /^Environment — (.+)$/, fields: ["environment"] },
]

/** Strict Step 6 Manual-QE shape check; every error names the line and the rule. @param {string} body @returns {string[]} */
export function validateBody(body) {
	/** @type {string[]} */
	const errors = []
	const lines = body.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n")
	const excerpt = (/** @type {string} */ t) => (t.length > 60 ? `${t.slice(0, 57)}...` : t)
	const check = (/** @type {Slot} */ slot, /** @type {number} */ i) => {
		const text = lines[i]
		const m = slot.re ? slot.re.exec(text) : text === "" ? [] : null
		if (!m) return errors.push(`line ${i + 1}: expected ${slot.key} (${slot.template || "blank line"}), got "${excerpt(text)}"`)
		slot.fields?.forEach((name, g) => {
			const v = m[g + 1]
			if (name && v !== undefined && v.length > FIELD_CAPS[name]) errors.push(`line ${i + 1}: ${name} is ${v.length} chars, cap ${FIELD_CAPS[name]}`)
		})
		if (slot.rows && /\[[^\]]*\]/.test(text.replace(/^- \[[^\]]*\]/, ""))) errors.push(`line ${i + 1}: row carries a [...] tag beyond the leading status`)
	}
	let i = 0
	for (const slot of SHAPE) {
		if (slot.rows) {
			const start = i
			while (i < lines.length && lines[i].startsWith("- ")) check(slot, i++)
			if (i === start) errors.push(`line ${i + 1}: expected at least one surface row (${slot.template})`)
			continue
		}
		if (i >= lines.length) errors.push(`line ${i + 1}: missing ${slot.key} (${slot.template || "blank line"})`)
		else check(slot, i++)
	}
	if (i < lines.length) errors.push(`line ${i + 1}: unexpected extra line "${excerpt(lines[i])}"; the body is exactly the Step 6 block`)
	lines.forEach((text, n) => {
		const scanned = text.startsWith("Verdict: ") ? text.replace(/(approve with note: ).*$/, "$1") : text
		for (const b of BANNED) if (b.re.test(b.narrative ? scanned : text)) errors.push(`line ${n + 1}: ${b.rule} is not allowed here`)
	})
	return errors
}

/** Every rule here reads the same consts validateBody enforces, so the printed contract cannot drift from the check. */
export function contractText() {
	const caps = Object.entries(FIELD_CAPS).map(([k, n]) => `  ${k}: ${n}`)
	return [
		"QE sign-off contract (afv-qe Step 6 body, Step 7 post). Enforced by `signoff.mjs post` and `validateBody`.",
		"",
		"Body: exactly these lines in order, nothing before or after:",
		...SHAPE.map((s) => (s.rows ? `${s.template}   (one or more)` : s.template || "(blank line)")),
		"",
		"Verdict forms (the only three):",
		...VERDICTS.map((v) => `  ${v}: ${ICON[v]}${v === "pass" ? "" : ": <note>"}`),
		"",
		"Field length caps (chars):",
		...caps,
		"",
		`Banned in the body: local /tmp paths, the token decisionNote, and run narrative (${NARRATIVE_PHRASES.map((p) => `"${p}"`).join(", ")}); narrative is allowed only in the approve-with-note clause.`,
		"Caveats go in report.md and the one short Verdict note clause, nowhere else; rows carry no [...] tags beyond the leading status.",
		"",
		"Stale head: refused by default when the PR head moved since /tmp/qe-tested-head; allowed only with --override-stale and recorded on the Verdict line as `(head moved: tested <sha>, now <sha>)` or `head moved` with both short shas in the note.",
		"Post only through `signoff.mjs post`; never hand-build the marker or run gh pr comment.",
	].join("\n")
}

/** @param {string} s */
const oneLine = (s) => String(s).replace(/\s+/g, " ").trim()

/** Non-template run narrative for report.md: everything the validated comment must not carry. @param {Result[]} results @param {Ctx & Record<string, any>} ctx */
export function renderReport(results, ctx) {
	const v = verdict(results, ctx)
	const out = [`# QE run report — PR ${ctx.pr ?? "?"} head ${ctx.head ?? "?"}`, "", `Verdict: ${v.verdict}${v.reasons.length ? ` — ${v.reasons.join("; ")}` : ""}`]
	if (ctx.movedHead) out.push("", "## Head moved", `tested ${ctx.movedHead.tested}, now ${ctx.movedHead.current}`)
	const hosts = ctx.run?.hosts ?? []
	if (hosts.length) out.push("", "## Hosts", ...hosts.map((/** @type {Record<string, any>} */ h) => `- ${Object.entries(h).map(([k, x]) => `${k}=${x}`).join(" ")}`))
	const groups = pendingByCause(results)
	if (Object.keys(groups).length) out.push("", "## Pending by cause", ...Object.entries(groups).map(([c, ids]) => `- ${PENDING_REASON[/** @type {keyof typeof PENDING_REASON} */ (c)] ?? c} (${c}): ${ids.join(", ")}`))
	const detail = results.flatMap((r) => {
		/** @type {Record<string, any>} */
		const x = r
		const lines = []
		if (x.round1) lines.push(`  - round 1: ${x.round1.status}${x.round1.observation ? ` — ${oneLine(x.round1.observation)}` : ""}; re-scored after retest`)
		if (x.decision) lines.push(`  - decision: ${x.decision}${x.decisionNote ? ` — ${oneLine(x.decisionNote)}` : ""}`)
		else if (x.decisionNote) lines.push(`  - note: ${oneLine(x.decisionNote)}`)
		if (x.retries) lines.push(`  - retries: ${x.retries}`)
		for (const s of x.switches ?? []) lines.push(`  - switch: ${oneLine(s)}`)
		if (x.host) lines.push(`  - host: ${typeof x.host === "object" ? Object.entries(x.host).map(([k, y]) => `${k}=${y}`).join(" ") : x.host}`)
		return lines.length ? [`- ${r.id} (${r.surface}, ${effective(r)})`, ...lines] : []
	})
	if (detail.length) out.push("", "## Per-scenario narrative", ...detail)
	return `${out.join("\n")}\n`
}

const HEADER = "## AFV-QE sign-off"
const FOOTER = "_Evidence follows the PR's QE Checklist flavor; it does not replace tests or code review._"
const TESTED_HEAD_FILE = "/tmp/qe-tested-head"
const SIGNOFF_FILE = "/tmp/qe-signoff.md"
const RC_FILE = ".github/release-candidate.json"
const BOOLEAN_FLAGS = ["override-stale", "dry-run"]

/** The one seam to gh, git, the filesystem and the clock; tests inject fakes so nothing reaches the network. */
export const defaultDeps = {
	/** @param {string[]} args */
	gh: (args) => execFileSync("gh", args, { encoding: "utf8" }),
	/** @param {string[]} args */
	git: (args) => execFileSync("git", args, { encoding: "utf8" }),
	/** @param {string} p */
	read: (p) => fs.readFileSync(p, "utf8"),
	/** @param {string} p @param {string} text */
	write: (p, text) => fs.writeFileSync(p, text),
	/** @param {number} ms */
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

/** The verdict a body's Verdict line states, or undefined when it matches none of the three forms. @param {string} body */
export const bodyVerdict = (body) => {
	const line = body.split("\n").find((l) => l.startsWith("Verdict: ")) ?? ""
	return VERDICTS.find((v) => line.startsWith(`Verdict: ${ICON[v]}`))
}

/** afv-qe Step 7, fail-closed: every check aborts (throws) before anything posts. @param {{ body: string, verdict?: string, pr: string, overrideStale?: boolean, commentId?: string, dryRun?: boolean, testedHeadFile?: string, out?: string }} opts @param {typeof defaultDeps} [deps] */
export async function postSignoff(opts, deps = defaultDeps) {
	const verdictFlag = VERDICTS.find((v) => v === opts.verdict)
	if (!verdictFlag) throw new Error(`abort: --verdict must be ${VERDICTS.join("|")} (got '${opts.verdict || "unset"}')`)
	if (!opts.pr) throw new Error("abort: --pr is required")
	const body = deps.read(opts.body).replace(/\s+$/, "")
	if (!body) throw new Error(`abort: ${opts.body} is empty; write the Step 6 block first`)
	const errors = validateBody(body)
	if (errors.length) throw new Error(`abort: body is not the Step 6 shape:\n${errors.join("\n")}`)
	if (bodyVerdict(body) !== verdictFlag) throw new Error(`abort: --verdict ${verdictFlag} does not match the body's Verdict line`)
	const tested = deps.read(opts.testedHeadFile ?? TESTED_HEAD_FILE).trim()
	if (!/^[0-9a-f]{40}$/i.test(tested)) throw new Error(`abort: tested head in ${TESTED_HEAD_FILE} is not a full sha`)
	const current = deps.gh(["pr", "view", opts.pr, "--json", "headRefOid", "-q", ".headRefOid"]).trim()
	const moved = current.toLowerCase() !== tested.toLowerCase()
	if (moved) {
		if (!opts.overrideStale) throw new Error(`abort: tested ${tested} but PR is now ${current}; re-run AFV-QE`)
		const line = body.split("\n").find((l) => l.startsWith("Verdict: ")) ?? ""
		const both = [tested, current].every((sha) => line.includes(sha.slice(0, 7)))
		if (!/head moved/i.test(line) || !both)
			throw new Error(`abort: --override-stale needs the Verdict line to say "head moved" with both ${tested.slice(0, 7)} and ${current.slice(0, 7)}`)
	}
	const poster = deps.gh(["api", "user", "--jq", ".type"]).trim()
	if (poster !== "User") throw new Error(`abort: QE sign-off must be posted by a human GitHub user, not ${poster || "an app/bot"}`)
	const changed = deps.gh(["pr", "diff", opts.pr, "--name-only"]).split(/\r?\n/)
	let product = ""
	if (changed.includes(RC_FILE)) {
		product = String(JSON.parse(deps.git(["show", `${tested}:${RC_FILE}`])).productSourceSha ?? "")
		if (!/^[0-9a-f]{40}$/i.test(product)) throw new Error("abort: release candidate productSourceSha must be a full SHA")
	}
	const text = `<!-- afv-qe:signoff sha=${tested}${product ? ` product=${product}` : ""} verdict=${verdictFlag} -->\n${HEADER}\n\n${body}\n\n${FOOTER}\n`
	const out = opts.out ?? SIGNOFF_FILE
	deps.write(out, text)
	if (opts.dryRun) return { posted: false, text, out, moved }
	const statusPath = `repos/{owner}/{repo}/commits/${tested}/status`
	const newest = '([.statuses[] | select(.context=="QE sign-off")] | sort_by(.id) | last)'
	const before = deps.gh(["api", statusPath, "--jq", `${newest}.id // "-"`]).trim()
	if (opts.commentId) deps.gh(["api", "-X", "PATCH", `repos/{owner}/{repo}/issues/comments/${opts.commentId}`, "-F", `body=@${out}`])
	else deps.gh(["pr", "comment", opts.pr, "--body-file", out])
	const expected = verdictFlag === "block" ? "failure" : "success"
	let state = "pending"
	for (let i = 0; i < 6; i++) {
		const [id, s] = deps.gh(["api", statusPath, "--jq", `${newest} as $s | "\\($s.id // "-") \\($s.state // "pending")"`]).trim().split(" ")
		if (id !== before && s !== "pending") {
			state = s
			break
		}
		await deps.sleep(10000)
	}
	return { posted: true, text, out, moved, state, expected }
}

/** Like cdp.mjs parseArgs, but the known switches never swallow the next token. @param {string[]} argv */
export function parsePostArgs(argv) {
	/** @type {Record<string, string | boolean>} */
	const flags = {}
	for (let i = 0; i < argv.length; i++) {
		if (!argv[i].startsWith("--")) continue
		const k = argv[i].slice(2)
		flags[k] = BOOLEAN_FLAGS.includes(k) || i + 1 >= argv.length ? true : argv[++i]
	}
	return flags
}

/** @param {string[]} argv */
async function postMain(argv) {
	const f = parsePostArgs(argv)
	const str = (/** @type {string} */ k) => (typeof f[k] === "string" ? String(f[k]) : "")
	const r = await postSignoff({
		body: str("body"),
		verdict: str("verdict"),
		pr: str("pr"),
		overrideStale: !!f["override-stale"],
		commentId: str("comment-id") || undefined,
		dryRun: !!f["dry-run"],
	})
	if (!r.posted) return console.log(`${r.text}\ndry run: nothing posted (${r.out})`)
	console.log(`posted${r.moved ? " (stale head, move recorded on the Verdict line)" : ""}\nQE sign-off -> ${r.state} (expected ${r.expected})`)
	if (r.state !== r.expected) {
		console.error(`gate '${r.state}' != expected '${r.expected}'; self-diagnose per afv-qe Step 7 before claiming sign-off`)
		process.exit(3)
	}
}

/** @param {string[]} argv */
function reportMain(argv) {
	const { flags } = parseArgs(argv)
	if (!flags.results || !flags.ctx || !flags.out) throw new Error("report needs --results, --ctx and --out")
	const results = JSON.parse(fs.readFileSync(flags.results, "utf8"))
	const ctx = JSON.parse(fs.readFileSync(flags.ctx, "utf8"))
	fs.writeFileSync(flags.out, renderReport(results, ctx))
	console.log(`report -> ${flags.out}`)
}

/** @param {string[]} argv */
function main(argv) {
	const { flags } = parseArgs(argv)
	const results = JSON.parse(fs.readFileSync(flags.results, "utf8"))
	const ctx = flags.ctx ? JSON.parse(fs.readFileSync(flags.ctx, "utf8")) : {}
	if (flags["retest-list"]) return console.log(JSON.stringify(retestCandidates(results)))
	const v = verdict(results, ctx)
	if (flags.body && v.ready) fs.writeFileSync(flags.body, `${renderBody(results, ctx)}\n`)
	console.log(JSON.stringify(v, null, 2))
	if (!v.ready) process.exit(2)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const argv = process.argv.slice(2)
	const table = {
		post: () => postMain(argv.slice(1)),
		report: () => reportMain(argv.slice(1)),
		contract: () => console.log(contractText()),
	}
	const sub = Object.hasOwn(table, argv[0]) ? table[/** @type {keyof typeof table} */ (argv[0])] : undefined
	void (async () => (sub ? sub() : main(argv)))().catch((e) => {
		console.error(e instanceof Error ? e.message : String(e))
		process.exit(1)
	})
}
