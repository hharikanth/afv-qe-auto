// @ts-check
// Unit tests for signoff.mjs: the verdict rules from afv-qe Step 6 and the pending-until-a-person-decides contract.
import { describe, expect, it } from "vitest"
import { checkResults, effective, renderBody, verdict } from "../signoff.mjs"

/** @param {string} id @param {object} [extra] */
const r = (id, extra = {}) => ({
	id,
	surface: id,
	risk: "MED",
	status: "PASS",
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
		expect(checkResults([r("a", { status: "PENDING-HUMAN", decision: "MAYBE" })])[0]).toMatch(/not one of/)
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
		const v = verdict([r("a"), r("g", { status: "PENDING-HUMAN" })])
		expect(v).toMatchObject({ verdict: "undecided", ready: false, pending: ["g"], provisional: "pass" })
	})
	it("takes a person's decision: PASS clears it, NOT TESTED downgrades to warn, FAIL on HIGH blocks", () => {
		expect(verdict([r("g", { status: "PENDING-HUMAN", decision: "PASS" })]).verdict).toBe("pass")
		expect(verdict([r("g", { status: "PENDING-HUMAN", decision: "NOT TESTED" })]).verdict).toBe("warn")
		expect(verdict([r("g", { risk: "HIGH", status: "PENDING-HUMAN", decision: "FAIL" })]).verdict).toBe("block")
		expect(effective(r("g", { status: "PENDING-HUMAN" }))).toBe("PENDING-HUMAN")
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

describe("renderBody", () => {
	it("tags a person-decided item and states the automated origin", () => {
		const body = renderBody([r("gate", { status: "PENDING-HUMAN", decision: "PASS" })], { head: "abc", title: "t", pr: "1" })
		expect(body).toMatch(/automated, agent-driven/)
		expect(body).toMatch(/\[PASS\] gate .*agent-observed, human-decided/)
		expect(body).toMatch(/Verdict: ✅ OK to approve/)
	})
})
