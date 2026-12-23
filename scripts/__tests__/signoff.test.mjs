// @ts-check
// Unit tests for signoff.mjs: the verdict rules from afv-qe Step 6 and the pending-until-a-person-decides contract.
import { describe, expect, it } from "vitest"
import {
	applyRetest,
	checkResults,
	effective,
	formatPending,
	missingCtx,
	PENDING_REASONS,
	pendingByCause,
	renderBody,
	renderSurfaces,
	retestCandidates,
	validateBody,
	verdict,
	NARRATIVE_PHRASES,
	FIELD_CAPS,
	evidenceRef,
} from "../signoff.mjs"

/** @param {string} id @param {object} [extra] */
const r = (id, extra = {}) => ({
	id,
	surface: id,
	risk: "MED",
	status: "PASS",
	observation: "ok",
	evidence: { log: "evt=turn.completed" },
	...extra,
})

describe("checkResults", () => {
	it("rejects an agent-written NOT TESTED or INCONCLUSIVE", () => {
		expect(checkResults([r("a", { status: "NOT TESTED" })])[0]).toMatch(/only a person may decide/)
		expect(checkResults([r("a", { status: "INCONCLUSIVE" })])).toHaveLength(1)
	})
	it("rejects a decision on a non-pending result or an unknown decision", () => {
		expect(checkResults([r("a", { decision: "PASS" })])[0]).toMatch(/non-pending/)
		expect(checkResults([r("a", { status: "PENDING-HUMAN", pendingReason: "consent-prompt", decision: "MAYBE" })])[0]).toMatch(/not one of/)
	})
})

describe("pendingReason", () => {
	it("rejects a PENDING-HUMAN with no pendingReason or an unknown one", () => {
		const { pendingReason: _p, ...bare } = r("a", { status: "PENDING-HUMAN", pendingReason: "x" })
		expect(checkResults([bare])[0]).toMatch(/needs a pendingReason/)
		expect(checkResults([r("a", { status: "PENDING-HUMAN", pendingReason: "" })])).toHaveLength(1)
		expect(checkResults([r("a", { status: "PENDING-HUMAN", pendingReason: "bored" })])[0]).toMatch(/consent-prompt/)
		expect(verdict([bare]).verdict).toBe("invalid")
	})
	it("accepts every listed reason and keeps the list single-sourced", () => {
		for (const pendingReason of PENDING_REASONS) expect(checkResults([r("a", { status: "PENDING-HUMAN", pendingReason })])).toEqual([])
		expect(PENDING_REASONS).toEqual(
			expect.arrayContaining(["consent-prompt", "native-dialog", "rate-limit", "transient-llm", "driver-gap", "org-needed", "time-budget"]),
		)
	})
	it("groups pending items by cause and drops decided ones", () => {
		const rs = [
			r("a", { status: "PENDING-HUMAN", pendingReason: "native-dialog" }),
			r("b", { status: "PENDING-HUMAN", pendingReason: "consent-prompt" }),
			r("c", { status: "PENDING-HUMAN", pendingReason: "native-dialog" }),
			r("d", { status: "PENDING-HUMAN", pendingReason: "rate-limit", decision: "PASS" }),
		]
		expect(pendingByCause(rs)).toEqual({ "native-dialog": ["a", "c"], "consent-prompt": ["b"] })
		expect(verdict(rs).pendingByCause).toEqual(pendingByCause(rs))
		expect(formatPending(pendingByCause(rs))).toBe("native OS dialog (native-dialog): a, c; consent prompt (consent-prompt): b")
	})
	it("names the causes on the undecided verdict line", () => {
		const body = renderBody([r("a", { status: "PENDING-HUMAN", pendingReason: "native-dialog" })], ctxFull)
		expect(body).toMatch(/Verdict: UNDECIDED — pending items — native OS dialog \(native-dialog\): a/)
	})
	it("carries the cause into the body where a pending item is listed", () => {
		const row = renderSurfaces([r("a", { status: "PENDING-HUMAN", pendingReason: "driver-gap" })])
		expect(row).toMatch(/\[PENDING-HUMAN\].* — pending: driver-gap — evidence/)
		expect(renderSurfaces([r("a", { status: "PENDING-HUMAN", pendingReason: "driver-gap", decision: "PASS" })])).not.toMatch(/pending:/)
	})
})

describe("verdict", () => {
	it("passes when everything passes with evidence", () => {
		expect(verdict([r("a"), r("b")]).verdict).toBe("pass")
	})
	it("blocks on a failed HIGH surface and only warns on a failed MED one", () => {
		expect(verdict([r("a", { risk: "HIGH", status: "FAIL" })]).verdict).toBe("block")
		expect(verdict([r("a", { status: "FAIL" })]).verdict).toBe("warn")
	})
	it("is undecided, never postable, while any item awaits a person", () => {
		const v = verdict([r("a"), r("g", { status: "PENDING-HUMAN", pendingReason: "consent-prompt" })])
		expect(v).toMatchObject({ verdict: "undecided", ready: false, pending: ["g"], provisional: "pass" })
	})
	it("takes a person's decision: PASS clears it, NOT TESTED downgrades to warn, FAIL on HIGH blocks", () => {
		expect(verdict([r("g", { status: "PENDING-HUMAN", pendingReason: "consent-prompt", decision: "PASS" })]).verdict).toBe("pass")
		expect(verdict([r("g", { status: "PENDING-HUMAN", pendingReason: "consent-prompt", decision: "NOT TESTED" })]).verdict).toBe("warn")
		expect(verdict([r("g", { risk: "HIGH", status: "PENDING-HUMAN", pendingReason: "consent-prompt", decision: "FAIL" })]).verdict).toBe("block")
		expect(effective(r("g", { status: "PENDING-HUMAN", pendingReason: "consent-prompt" }))).toBe("PENDING-HUMAN")
	})
	it("warns on a PASS with no log, but accepts an inspected screenshot for a visual surface", () => {
		expect(verdict([r("a", { evidence: {} })]).verdict).toBe("warn")
		expect(verdict([r("a", { evidence: { screenshot: "a.png" }, visual: true })]).verdict).toBe("pass")
		expect(verdict([r("a", { evidence: { screenshot: "a.png" } })]).verdict).toBe("warn")
	})
	it("blocks a failed activation and warns on unexplained logs, unmatched turns, partial logs, console errors", () => {
		expect(verdict([r("a")], { activation: "FAIL" }).verdict).toBe("block")
		expect(verdict([r("a")], { logs: { warnError: 2 } }).verdict).toBe("warn")
		expect(verdict([r("a")], { logs: { warnError: 2, warnErrorExplained: true } }).verdict).toBe("pass")
		expect(verdict([r("a")], { logs: { started: 3, completed: 2 } }).verdict).toBe("warn")
		expect(verdict([r("a")], { logs: { full: false } }).verdict).toBe("warn")
		expect(verdict([r("a")], { consoleClean: false }).verdict).toBe("warn")
	})
	it("flags a fired axis that exercised a single value", () => {
		const one = { axes: { model: { fired: true, harnesses: ["claude"] } } }
		const two = { axes: { model: { fired: true, harnesses: ["claude", "mastra"] } } }
		expect(verdict([r("a")], one).verdict).toBe("warn")
		expect(verdict([r("a")], two).verdict).toBe("pass")
		expect(verdict([r("a")], { axes: { org: { fired: true, orgs: ["x"] } } }).verdict).toBe("warn")
	})
})

const ctxFull = {
	head: "abcdef1",
	title: "t",
	pr: "1",
	idealEnv: "any",
	timeMin: 12,
	activation: "PASS",
	consoleClean: true,
	logs: { warnError: 0, teardownFailures: 0, started: 2, completed: 2, full: true },
	beforeAfter: "turn failed -> succeeds",
	baselineSkipped: "none — both applicable baselines run",
	linkedWi: "none",
	regressionGuard: "none — coverage adequate for what I exercised",
	coverage: { models: "claude-x → claude", orgs: "sdb · entitled", runtime: "salesforce" },
	environment: "VSIX 4.43.1 (darwin-arm64) sha256 abcdef123456 · code 1.100 · 15.1 arm64",
}

describe("renderBody", () => {
	it("renders afv-qe Step 6 line for line, with no automation wording or row tags", () => {
		const body = renderBody([r("gate", { status: "PENDING-HUMAN", pendingReason: "consent-prompt", decision: "PASS" })], ctxFull)
		const labels = body
			.split("\n")
			.filter(Boolean)
			.map((l) => l.split(/[:—]/)[0].replace(/^- .*/, "- row"))
		expect(labels).toEqual([
			"QE manual validation ",
			"VSIX built from head abcdef1  ·  Ideal env",
			"Risky surfaces tested",
			"- row",
			"Activation",
			"Logs",
			"Before→after",
			"Baseline skipped?",
			"Linked WI",
			"Regression-guard",
			"Verdict",
			"Coverage ",
			"Environment ",
		])
		expect(body).not.toMatch(/automated|agent-driven|agent-observed/)
		expect(body).toMatch(/Verdict: ✅ OK to approve/)
		expect(body).toMatch(/Logs: 0 WARN\/ERROR · teardown-failure: none · turns: 2\/2 · full/)
	})
	it("refuses to render when any Step 6 field is missing", () => {
		const { linkedWi: _w, ...rest } = ctxFull
		expect(() => renderBody([r("a")], rest)).toThrow(/linkedWi/)
		expect(missingCtx({ ...ctxFull, coverage: { models: "m" } })).toContain("coverage.{models,orgs,runtime}")
		expect(missingCtx({ ...ctxFull, consoleClean: undefined })).toContain("consoleClean")
	})
})

describe("retest", () => {
	it("lists only round 1 FAILs that were not retested, never pending or passing items", () => {
		const rs = [
			r("a", { status: "FAIL" }),
			r("b"),
			r("c", { status: "PENDING-HUMAN", pendingReason: "consent-prompt" }),
			r("d", { status: "FAIL", round1: { status: "FAIL" } }),
		]
		expect(retestCandidates(rs)).toEqual(["a"])
	})
	it("lets the retest outcome replace round 1 while keeping round 1 for the audit trail", () => {
		const first = r("a", { status: "FAIL", observation: "boom" })
		const merged = applyRetest(first, r("a", { observation: "ok" }))
		expect(merged).toMatchObject({ status: "PASS", observation: "ok", round1: { status: "FAIL", observation: "boom" } })
		expect(retestCandidates([merged])).toEqual([])
	})
})

describe("validateBody", () => {
	const good = () => renderBody([r("a"), r("b", { status: "FAIL" })], ctxFull)
	/** @param {string} from @param {string} to */
	const edit = (from, to) => good().replace(from, to)
	it("accepts what renderBody emits, with the release-scope header", () => {
		expect(validateBody(good())).toEqual([])
		expect(validateBody(edit(/^.*\n/.exec(good())[0], "QE stable-cut validation — cut v4.42.0→4.43.0\n"))).toEqual([])
	})
	it("rejects an extra line, a header and a missing line, naming the line", () => {
		expect(validateBody(`${good()}\nnote`)[0]).toMatch(/line 19: unexpected extra line/)
		expect(validateBody(`## AFV-QE sign-off\n${good()}`)[0]).toMatch(/line 1: expected header/)
		expect(validateBody(edit(/Baseline skipped\?:.*\n/.exec(good())[0], "")).join("\n")).toMatch(/expected baseline/)
	})
	it("rejects a row with a tag beyond the leading status", () => {
		expect(validateBody(edit("evidence: evt=turn.completed", "evidence: evt=turn.completed [claude ✅]")).join()).toMatch(/\[\.\.\.\] tag/)
	})
	it("rejects /tmp paths, decisionNote and narrative phrases in a row", () => {
		for (const bad of ["/tmp/x.png", "/private/tmp/x", "decisionNote", ...NARRATIVE_PHRASES])
			expect(validateBody(edit("evt=turn.completed", `evt=${bad}`)).join(), bad).toMatch(/not allowed here/)
	})
	it("allows narrative phrases only inside the approve-with-note clause", () => {
		const warn = good().replace(/^Verdict: .*$/m, "Verdict: ⚠️ approve with note: re-scored after round 1 per user's direction; not re-tested")
		expect(validateBody(warn)).toEqual([])
		expect(validateBody(warn.replace("not re-tested", "see /tmp/x")).join()).toMatch(/\/tmp\//)
		expect(validateBody(warn.replace("Time: ~12", "Time: re-scored ~12")).join()).toBeTruthy()
	})
	it("enforces per-field caps from one table", () => {
		expect(validateBody(edit("Linked WI: none", `Linked WI: ${"x".repeat(FIELD_CAPS.linkedWi + 1)}`))[0]).toMatch(/linkedWi is \d+ chars, cap 200/)
		expect(validateBody(edit('"t"', `"${"t".repeat(FIELD_CAPS.title + 1)}"`))[0]).toMatch(/title/)
	})
	it("rejects a malformed verdict line", () => {
		expect(validateBody(good().replace(/^Verdict: .*$/m, "Verdict: approved"))[0]).toMatch(/expected verdict/)
	})
	it("makes renderBody throw rather than emit a body that breaks the shape", () => {
		expect(() => renderBody([r("a", { observation: "see /tmp/a.png" })], ctxFull)).toThrow(/local \/tmp\/ path/)
	})
})

describe("evidenceRef", () => {
	it("collapses absolute paths to file names and keeps event names", () => {
		expect(evidenceRef("evt=turn.completed screenshot /private/tmp/run/a.png")).toBe("evt=turn.completed screenshot a.png")
		expect(renderSurfaces([r("a", { evidence: { log: "evt=x", screenshot: "/tmp/r/a.png" } })])).toBe(
			"- [PASS] a — ok — evidence: evt=x · screenshot a.png (agent-inspected)",
		)
	})
})
