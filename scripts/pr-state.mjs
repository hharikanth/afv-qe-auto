#!/usr/bin/env node
// @ts-check
// PR-state guard for afv-qe-auto: a run against a merged, closed or already-signed-off PR is wasted work, so surface that before Step A. See SKILL.md Step 0.
// `assess` is pure; the CLI shells out to `gh` with array args and never posts.
//
// Usage:
//   pr-state.mjs check --pr N [--repo owner/name]   # {ok, findings[], head, ...}; exit 3 when the user must decide
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { parseArgs } from "./cdp.mjs"

/** Same marker afv-qe's Step 6 writes as the first line of its sign-off comment. */
const MARKER = /^<!-- afv-qe:signoff sha=([0-9a-f]{7,40})(?: product=[0-9a-f]{7,40})? verdict=(pass|warn|block) -->/

/**
 * @typedef {object} PrView
 * @property {string} state OPEN | MERGED | CLOSED
 * @property {boolean} [isDraft]
 * @property {string} headRefOid
 * @property {{ body?: string }[]} [comments]
 */

/** @param {string} body @returns {{ sha: string, verdict: string } | undefined} */
export function parseMarker(body) {
	const m = MARKER.exec((body ?? "").split(/\r?\n/, 1)[0])
	return m ? { sha: m[1], verdict: m[2] } : undefined
}

/**
 * @param {PrView} view
 * @returns {{ ok: boolean, head: string, findings: { kind: "merged" | "closed" | "draft" | "signed-off", detail: string }[] }}
 */
export function assess(view) {
	/** @type {{ kind: "merged" | "closed" | "draft" | "signed-off", detail: string }[]} */
	const findings = []
	if (view.state === "MERGED") findings.push({ kind: "merged", detail: "the PR is already merged" })
	if (view.state === "CLOSED") findings.push({ kind: "closed", detail: "the PR is closed without merging" })
	if (view.state === "OPEN" && view.isDraft) findings.push({ kind: "draft", detail: "the PR is still a draft" })
	const prior = (view.comments ?? [])
		.map((c) => parseMarker(c.body ?? ""))
		.filter((m) => m && view.headRefOid.startsWith(m.sha))
		.at(-1)
	if (prior)
		findings.push({ kind: "signed-off", detail: `a ${prior.verdict} sign-off already exists for head ${prior.sha.slice(0, 7)}` })
	return { ok: findings.length === 0, head: view.headRefOid, findings }
}

/** @param {string} pr @param {string | undefined} repo @returns {PrView} */
function fetchView(pr, repo) {
	const args = ["pr", "view", pr, "--json", "state,isDraft,headRefOid,comments", ...(repo ? ["-R", repo] : [])]
	return JSON.parse(execFileSync("gh", args, { encoding: "utf8" }))
}

/** @param {string[]} args */
function main(args) {
	const { flags, rest } = parseArgs(args)
	if (rest[0] !== "check" || !flags.pr) throw new Error("usage: pr-state.mjs check --pr N [--repo owner/name]")
	const r = assess(fetchView(String(flags.pr), flags.repo))
	console.log(JSON.stringify(r, null, 2))
	if (!r.ok) process.exit(3)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		main(process.argv.slice(2))
	} catch (e) {
		console.error(e instanceof Error ? e.message : String(e))
		process.exit(1)
	}
}
