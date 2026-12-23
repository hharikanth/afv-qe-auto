// @ts-check
// Unit tests for signoff.mjs: the verdict rules from afv-qe Step 6 and the pending-until-a-person-decides contract.
import fs from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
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
	postSignoff,
	parsePostArgs,
	bodyVerdict,
	verdict,
	NARRATIVE_PHRASES,
	FIELD_CAPS,
	evidenceRef,
	contractText,
	renderReport,
	templateFieldErrors,
	SHAPE,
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

describe("postSignoff", () => {
	const TESTED = "a".repeat(40)
	const MOVED = "b".repeat(40)
	const okBody = renderBody([r("a")], { ...ctxFull, head: "aaaaaaa" })
	/** @param {{ files?: Record<string, string>, head?: string, poster?: string, changed?: string, states?: string[], rc?: string }} [o] */
	const fake = (o = {}) => {
		/** @type {string[][]} */
		const calls = []
		/** @type {Record<string, string>} */
		const files = { "/b.md": okBody, "/h": `${TESTED}\n`, ...o.files }
		const states = [...(o.states ?? ["-  pending", "7 success"])]
		const deps = {
			gh: (/** @type {string[]} */ a) => {
				calls.push(a)
				const j = a.join(" ")
				if (j.startsWith("pr view")) return `${o.head ?? TESTED}\n`
				if (j.startsWith("api user")) return `${o.poster ?? "User"}\n`
				if (j.startsWith("pr diff")) return o.changed ?? "src/a.ts\n"
				if (j.includes("/status")) return `${states.length > 1 ? states.shift() : states[0]}\n`
				return ""
			},
			git: (/** @type {string[]} */ a) => {
				calls.push(["git", ...a])
				return o.rc ?? JSON.stringify({ productSourceSha: "c".repeat(40) })
			},
			read: (/** @type {string} */ p) => files[p] ?? "",
			write: (/** @type {string} */ p, /** @type {string} */ t) => void (files[p] = t),
			sleep: async () => {},
		}
		return { deps, calls, files }
	}
	const opts = { body: "/b.md", verdict: "pass", pr: "9", testedHeadFile: "/h", out: "/o.md" }
	const posts = (/** @type {string[][]} */ calls) => calls.filter((c) => c[0] === "pr" && c[1] === "comment" || c.includes("PATCH"))

	it("builds the marker, header, body and footer, posts once and polls the gate", async () => {
		const { deps, calls, files } = fake()
		const res = await postSignoff(opts, deps)
		expect(files["/o.md"]).toBe(
			`<!-- afv-qe:signoff sha=${TESTED} verdict=pass -->\n## AFV-QE sign-off\n\n${okBody}\n\n_Evidence follows the PR's QE Checklist flavor; it does not replace tests or code review._\n`,
		)
		expect(posts(calls)).toEqual([["pr", "comment", "9", "--body-file", "/o.md"]])
		expect(res).toMatchObject({ posted: true, state: "success", expected: "success" })
	})
	it("aborts on a missing or unknown verdict, an empty body and a non-conforming body", async () => {
		for (const verdict of [undefined, "", "approve"]) await expect(postSignoff({ ...opts, verdict }, fake().deps)).rejects.toThrow(/--verdict must be pass\|warn\|block/)
		await expect(postSignoff(opts, fake({ files: { "/b.md": "\n" } }).deps)).rejects.toThrow(/empty/)
		await expect(postSignoff(opts, fake({ files: { "/b.md": `${okBody}\nextra` } }).deps)).rejects.toThrow(/Step 6 shape/)
		await expect(postSignoff({ ...opts, verdict: "block" }, fake().deps)).rejects.toThrow(/does not match/)
	})
	it("aborts on a head mismatch without posting", async () => {
		const f = fake({ head: MOVED })
		await expect(postSignoff(opts, f.deps)).rejects.toThrow(/tested a{40} but PR is now b{40}/)
		expect(posts(f.calls)).toEqual([])
	})
	it("aborts on a non-full tested head and on a bot poster", async () => {
		await expect(postSignoff(opts, fake({ files: { "/h": "abc" } }).deps)).rejects.toThrow(/full sha/)
		await expect(postSignoff(opts, fake({ poster: "Bot" }).deps)).rejects.toThrow(/human GitHub user/)
	})
	it("lets --override-stale post only when the Verdict line names the move and both short shas", async () => {
		const warn = (/** @type {string} */ note) =>
			okBody.replace(/^Verdict: .*$/m, `Verdict: ⚠️ approve with note: ${note}`)
		const o = { ...opts, verdict: "warn", overrideStale: true }
		const bare = fake({ head: MOVED, files: { "/b.md": warn("minor") } })
		await expect(postSignoff(o, bare.deps)).rejects.toThrow(/head moved/)
		const half = fake({ head: MOVED, files: { "/b.md": warn("head moved since aaaaaaa") } })
		await expect(postSignoff(o, half.deps)).rejects.toThrow(/bbbbbbb/)
		const good = fake({ head: MOVED, files: { "/b.md": warn("head moved: tested aaaaaaa, now bbbbbbb") } })
		await expect(postSignoff(o, good.deps)).resolves.toMatchObject({ posted: true, moved: true })
		expect(good.files["/o.md"]).toMatch(`sha=${TESTED} verdict=warn`)
		expect(posts(good.calls)).toHaveLength(1)
		await expect(postSignoff({ ...o, overrideStale: false }, fake({ head: MOVED, files: good.files }).deps)).rejects.toThrow(/re-run AFV-QE/)
	})
	it("adds product=<sha> when the PR changes the release candidate and rejects a short one", async () => {
		const f = fake({ changed: "a\n.github/release-candidate.json\n" })
		await postSignoff({ ...opts, dryRun: true }, f.deps)
		expect(f.files["/o.md"].split("\n")[0]).toBe(`<!-- afv-qe:signoff sha=${TESTED} product=${"c".repeat(40)} verdict=pass -->`)
		expect(f.calls).toContainEqual(["git", "show", `${TESTED}:.github/release-candidate.json`])
		const bad = fake({ changed: ".github/release-candidate.json\n", rc: JSON.stringify({ productSourceSha: "c1" }) })
		await expect(postSignoff(opts, bad.deps)).rejects.toThrow(/productSourceSha/)
	})
	it("dry-run writes the file and posts nothing", async () => {
		const f = fake()
		const res = await postSignoff({ ...opts, dryRun: true }, f.deps)
		expect(res.posted).toBe(false)
		expect(f.files["/o.md"]).toBe(res.text)
		expect(posts(f.calls)).toEqual([])
	})
	it("edits the named comment through gh api PATCH instead of creating one", async () => {
		const f = fake()
		await postSignoff({ ...opts, commentId: "123" }, f.deps)
		expect(posts(f.calls)).toEqual([["api", "-X", "PATCH", "repos/{owner}/{repo}/issues/comments/123", "-F", "body=@/o.md"]])
	})
	it("reports a block as expecting failure and a stuck gate as pending", async () => {
		const blocked = okBody.replace(/^Verdict: .*$/m, "Verdict: ❌ do not approve: HIGH surface FAIL")
		const f = fake({ files: { "/b.md": blocked }, states: ["- pending", "9 failure"] })
		await expect(postSignoff({ ...opts, verdict: "block" }, f.deps)).resolves.toMatchObject({ state: "failure", expected: "failure" })
		const stuck = fake({ states: ["- pending"] })
		await expect(postSignoff(opts, stuck.deps)).resolves.toMatchObject({ state: "pending", expected: "success" })
	})
	it("parses switches without letting them swallow the next flag", () => {
		expect(parsePostArgs(["--body", "/b", "--override-stale", "--pr", "9", "--dry-run"])).toEqual({ body: "/b", "override-stale": true, pr: "9", "dry-run": true })
		expect(bodyVerdict(okBody)).toBe("pass")
	})
})

const here = dirname(fileURLToPath(import.meta.url))
const fixture = (/** @type {string} */ n) => fs.readFileSync(join(here, "fixtures", n), "utf8")
const fxResults = JSON.parse(fixture("results.json"))
const fxCtx = JSON.parse(fixture("ctx.json"))

describe("contractText", () => {
	const text = contractText()
	it("derives caps, narrative phrases, verdict forms and the shape from the validator's own consts", () => {
		for (const [k, n] of Object.entries(FIELD_CAPS)) expect(text).toContain(`${k}: ${n}`)
		for (const p of NARRATIVE_PHRASES) expect(text).toContain(`"${p}"`)
		for (const s of SHAPE.filter((x) => x.template)) expect(text).toContain(s.template)
		for (const v of ["✅ OK to approve", "⚠️ approve with note: <note>", "❌ do not approve: <note>"]) expect(text).toContain(v)
	})
	it("states the caveat rule and the stale-head policy", () => {
		expect(text).toMatch(/report\.md and the one short Verdict note clause, nowhere else/)
		expect(text).toMatch(/refused by default.*only with --override-stale.*Verdict line/s)
	})
})

describe("renderReport", () => {
	const report = renderReport(fxResults, fxCtx)
	it("carries the run narrative the comment must not", () => {
		expect(report).toMatch(/tested abcdef1, now 9f8e7d6/)
		expect(report).toMatch(/decision: PASS — user confirmed the saved file opens/)
		expect(report).toMatch(/switch: claude-x rate limited/)
		expect(report).toMatch(/retries: 1/)
		expect(renderReport([r("x", { status: "PENDING-HUMAN", pendingReason: "native-dialog" })], fxCtx)).toMatch(/native OS dialog \(native-dialog\): x/)
		expect(report).toMatch(/port=9334 model=gpt-y/)
		expect(report).toMatch(/host: slot=b port=9334/)
	})
	it("records a retested row's round 1 outcome", () => {
		const retested = applyRetest(r("a", { status: "FAIL", observation: "boom" }), r("a"))
		expect(renderReport([retested], fxCtx)).toMatch(/round 1: FAIL — boom/)
	})
	it("keeps all of it out of the rendered body", () => {
		const body = renderBody(fxResults, fxCtx)
		expect(validateBody(body)).toEqual([])
		expect(body).not.toMatch(/decisionNote|retries|switch|9334|9f8e7d6/)
	})
})

describe("template-only ctx fields", () => {
	it.each(["environment", "regressionGuard", "beforeAfter"])("rejects narrative, a newline or an overlong %s", (k) => {
		for (const bad of ["fine\nsecond line", "x".repeat(400), "row was re-scored"]) {
			expect(templateFieldErrors({ ...ctxFull, [k]: bad })).not.toEqual([])
			expect(() => renderBody([r("a")], { ...ctxFull, [k]: bad })).toThrow(/not template content/)
		}
	})
})

describe("golden sign-off", () => {
	it("renders the fixture byte for byte as the committed golden file", () => {
		expect(`${renderBody(fxResults, fxCtx)}\n`).toBe(fixture("golden-body.md"))
	})
	it("passes the strict validator", () => {
		expect(validateBody(fixture("golden-body.md"))).toEqual([])
	})
})

describe("afv-qe Step 6 template sync", () => {
	const skill = join(here, "..", "..", "..", "afv-qe", "SKILL.md")
	const LABELS = [
		"QE manual validation —",
		"VSIX built from head",
		"Risky surfaces tested:",
		"Activation:",
		"Logs:",
		"Before→after:",
		"Baseline skipped?:",
		"Linked WI:",
		"Regression-guard:",
		"Verdict:",
		"Coverage —",
		"Environment —",
	]
	it.skipIf(!fs.existsSync(skill))("finds every label in afv-qe's Step 6 and in this renderer's output", () => {
		const step6 = fs.readFileSync(skill, "utf8").split(/^## Step 6 /m)[1]?.split(/^## Step 7 /m)[0] ?? ""
		expect(step6).not.toBe("")
		const body = fixture("golden-body.md")
		for (const label of LABELS) {
			expect(step6, `afv-qe Step 6 lost "${label}"; update signoff.mjs`).toContain(label)
			expect(body, `renderer lost "${label}"`).toContain(label)
		}
	})
})
