#!/usr/bin/env node
// @ts-check
// Deterministic verdict + afv-qe Step 6 body from per-scenario results, so the sign-off rules are code, not recall. See SKILL.md Step I.
// Dependency-free. The marker build and the post stay afv-qe Step 7's; this only decides the verdict and renders /tmp/qe-body.md.
//
// Usage:
//   signoff.mjs --results results.json --ctx ctx.json [--body /tmp/qe-body.md]   # prints {verdict, ready, reasons, pending}
import fs from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "./cdp.mjs"

/** The agent may only report these; NOT TESTED / INCONCLUSIVE exist solely as a person's decision on a pending item. */
export const AGENT_STATUSES = ["PASS", "FAIL", "PENDING-HUMAN"]
export const HUMAN_DECISIONS = ["PASS", "FAIL", "NOT TESTED", "INCONCLUSIVE"]
const PENDING = "PENDING-HUMAN"

/**
 * @typedef {object} Result
 * @property {string} id
 * @property {string} surface
 * @property {"HIGH" | "MED" | "LOW"} risk
 * @property {string} status one of AGENT_STATUSES
 * @property {string} [decision] a person's call on a PENDING-HUMAN item; one of HUMAN_DECISIONS
 * @property {string} [observation]
 * @property {{ log?: string, trace?: string, screenshot?: string }} [evidence]
 * @property {boolean} [visual] a screenshot the agent inspected corroborates it when the log cannot
 */

/** The status that counts: a person's decision replaces PENDING-HUMAN, nothing else. @param {Result} r */
export const effective = (r) => (r.status === PENDING ? (r.decision ?? PENDING) : r.status)

/** Schema gate: reject an agent-written NOT TESTED / INCONCLUSIVE and a decision on a non-pending item. @param {Result[]} results */
export function checkResults(results) {
	/** @type {string[]} */
	const errors = []
	for (const r of results) {
		if (!AGENT_STATUSES.includes(r.status))
			errors.push(`${r.id}: status "${r.status}" not allowed; only a person may decide NOT TESTED / INCONCLUSIVE`)
		if (r.decision !== undefined && r.status !== PENDING) errors.push(`${r.id}: decision set on a non-pending result`)
		if (r.decision !== undefined && !HUMAN_DECISIONS.includes(r.decision))
			errors.push(`${r.id}: decision "${r.decision}" not one of ${HUMAN_DECISIONS.join("|")}`)
	}
	return errors
}

/** A PASS the log does not corroborate is warn at best; a visual surface may lean on an inspected screenshot instead. @param {Result} r */
export const corroborated = (r) => !!(r.evidence?.log || r.evidence?.trace || (r.visual && r.evidence?.screenshot))

/**
 * @typedef {object} Ctx
 * @property {"PASS" | "FAIL"} [activation]
 * @property {boolean} [consoleClean]
 * @property {{ warnError?: number, warnErrorExplained?: boolean, started?: number, completed?: number, full?: boolean }} [logs]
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
	if (errors.length) return { verdict: /** @type {const} */ ("invalid"), ready: false, reasons: errors, pending: [] }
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
		provisional,
	}
}

const ICON = { pass: "✅ OK to approve", warn: "⚠️ approve with note", block: "❌ do not approve" }

/** afv-qe Step 6 Manual-QE rows; a person-confirmed row is tagged so the sign-off never reads as unaided automation. @param {Result[]} results */
export function renderSurfaces(results) {
	return results
		.map((r) => {
			const e = effective(r)
			const ev = r.evidence ?? {}
			const proof =
				[ev.log, ev.trace, ev.screenshot && `screenshot ${ev.screenshot} (agent-inspected)`].filter(Boolean).join(" · ") || "none"
			const tag = r.status === PENDING ? " [agent-observed, human-decided]" : ""
			return `- [${e}] ${r.surface} — ${r.observation ?? ""} — evidence: ${proof}${tag}`
		})
		.join("\n")
}

/** @param {Result[]} results @param {Ctx & { head: string, title: string, pr: string, env?: string, automation?: string }} ctx */
export function renderBody(results, ctx) {
	const v = verdict(results, ctx)
	const line =
		v.verdict === "undecided" || v.verdict === "invalid"
			? "UNDECIDED — pending items"
			: `${ICON[v.verdict]}${v.reasons.length ? `: ${v.reasons.join("; ")}` : ""}`
	return [
		`QE manual validation (automated, agent-driven on isolated dev hosts) — PR (item ${ctx.pr}) "${ctx.title}"`,
		`VSIX built from head ${ctx.head}`,
		ctx.automation ?? "",
		"",
		"Risky surfaces tested:",
		renderSurfaces(results),
		"",
		`Verdict: ${line}`,
		ctx.env ?? "",
	]
		.filter((x, i, a) => x !== "" || a[i - 1] !== "")
		.join("\n")
}

/** @param {string[]} argv */
function main(argv) {
	const { flags } = parseArgs(argv)
	const results = JSON.parse(fs.readFileSync(flags.results, "utf8"))
	const ctx = flags.ctx ? JSON.parse(fs.readFileSync(flags.ctx, "utf8")) : {}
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
