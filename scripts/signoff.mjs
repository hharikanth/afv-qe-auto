#!/usr/bin/env node
// @ts-check
// Deterministic verdict + afv-qe Step 6 body from per-scenario results, so the sign-off rules are code, not recall. See SKILL.md Step I.
// Dependency-free. The marker build and the post stay afv-qe Step 7's; this only decides the verdict and renders /tmp/qe-body.md.
//
// Usage:
//   signoff.mjs --results results.json --ctx ctx.json [--body /tmp/qe-body.md]   # prints {verdict, ready, reasons, pending}
//   signoff.mjs --results results.json --retest-list yes                           # ids of round 1 FAILs still to retest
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

/** afv-qe Step 6 Manual-QE rows, verbatim shape. @param {Result[]} results */
export function renderSurfaces(results) {
	return results
		.map((r) => {
			const ev = r.evidence ?? {}
			const proof =
				[ev.log, ev.trace, ev.screenshot && `screenshot ${ev.screenshot} (agent-inspected)`].filter(Boolean).join(" · ") || "none"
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

/** afv-qe Step 6 Manual-QE block, line for line; throws on a missing field so a partial body never posts. @param {Result[]} results @param {Ctx & Record<string, any>} ctx */
export function renderBody(results, ctx) {
	const missing = missingCtx(ctx)
	if (missing.length) throw new Error(`sign-off ctx is missing: ${[...new Set(missing)].join(", ")}`)
	const v = verdict(results, ctx)
	const line =
		v.verdict === "undecided" || v.verdict === "invalid"
			? `UNDECIDED — pending items${Object.keys(v.pendingByCause).length ? ` — ${formatPending(v.pendingByCause)}` : ""}`
			: `${ICON[v.verdict]}${v.reasons.length ? `: ${v.reasons.join("; ")}` : ""}`
	const l = ctx.logs
	return [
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
	try {
		main(process.argv.slice(2))
	} catch (e) {
		console.error(e instanceof Error ? e.message : String(e))
		process.exit(1)
	}
}
