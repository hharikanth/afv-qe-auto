// @ts-check
// Unit tests for plan.mjs: host sizing, slot layout, and the placement rules that decide where each scenario runs.
import { describe, expect, it } from "vitest"
import {
	budget,
	buildSlots,
	deferToHuman,
	estimate,
	expandAxes,
	fits,
	plan,
	preflight,
	recommendHosts,
	redistribute,
	sharedFixture,
	summarize,
	toUnits,
	validate,
} from "../plan.mjs"

const slots2 = buildSlots(2, ["org1", "org2"])
/** @param {string} id @param {"S"|"M"|"L"} cls @param {object} [extra] */
const sc = (id, cls, extra = {}) => ({ id, class: cls, ...extra })

describe("preflight", () => {
	it("defaults to 2 hosts and clamps requests to the resource cap and the hard max of 4", () => {
		expect(preflight({ totalMemGB: 64, cores: 12 })).toEqual({ cap: 4, hosts: 2, clamped: false })
		expect(preflight({ totalMemGB: 64, cores: 12, requested: 9 })).toEqual({ cap: 4, hosts: 4, clamped: true })
		expect(preflight({ totalMemGB: 8, cores: 4, requested: 4 })).toEqual({ cap: 1, hosts: 1, clamped: true })
	})
})

describe("buildSlots", () => {
	it("spreads over orgs first and gives same-org hosts different model families", () => {
		const four = buildSlots(4, ["org1", "org2"])
		expect(four.map((s) => `${s.org}:${s.family}`)).toEqual(["org1:claude", "org2:mastra", "org1:mastra", "org2:claude"])
		expect(buildSlots(2, ["org1", "org2"]).map((s) => s.family)).toEqual(["claude", "mastra"])
	})
})

describe("estimate and budget", () => {
	it("budgets 2x the estimate, capped by class", () => {
		expect(budget(sc("a", "M"))).toBe(6)
		expect(budget(sc("b", "L"))).toBe(50)
		expect(budget(sc("c", "L", { estimateMin: 40 }))).toBe(60)
		expect(estimate(sc("d", "S", { estimateMin: 2 }))).toBe(2)
	})
})

describe("expandAxes", () => {
	it("expands a model-axis scenario into one instance per family present, pinned to it", () => {
		const out = expandAxes([sc("picker", "M", { axes: { model: true } })], slots2)
		expect(out.map((s) => s.id)).toEqual(["picker@claude", "picker@mastra"])
		expect(out[0].needs?.family).toBe("claude")
	})
	it("expands org and model axes multiplicatively", () => {
		expect(expandAxes([sc("x", "S", { axes: { model: true, org: true } })], slots2)).toHaveLength(4)
	})
	it("never places a hostless scenario, so CI-only evidence takes no host slot", () => {
		const out = expandAxes([sc("ci-green", "S", { needs: { hostless: true } }), sc("real", "S")], slots2)
		expect(out.map((s) => s.id)).toEqual(["real"])
		const p = plan([sc("ci-green", "S", { needs: { hostless: true } })], slots2)
		expect([...p.slots.flatMap((x) => x.queue), ...p.pool, ...p.stranded]).toEqual([])
	})
})

describe("toUnits", () => {
	it("merges a same-session chain into one ordered unit", () => {
		const units = toUnits([
			sc("s1", "M", { needs: { chain: "stream" } }),
			sc("s2", "S", { needs: { chain: "stream" } }),
			sc("o", "S"),
		])
		expect(units).toHaveLength(2)
		expect(units[0].ids).toEqual(["s1", "s2"])
		expect(units[0].minutes).toBe(4)
	})
})

describe("fits", () => {
	it("respects org, family and fixture pins", () => {
		const unit = toUnits([sc("a", "S", { needs: { org: "org2", fixture: "npm" } })])[0]
		expect(fits(unit, { id: "A", org: "org2", family: "claude", fixture: "npm" })).toBe(true)
		expect(fits(unit, { id: "B", org: "org1", family: "claude", fixture: "npm" })).toBe(false)
		expect(fits(unit, { id: "C", org: "org2", family: "claude" })).toBe(false)
	})
})

describe("plan", () => {
	it("spreads long scenarios across hosts instead of stacking them", () => {
		const p = plan([sc("L1", "L"), sc("L2", "L"), sc("m", "M")], slots2)
		expect(p.slots.map((s) => s.queue.filter((u) => u.long).length)).toEqual([1, 1])
	})

	it("keeps unpinned short scenarios in a shared pool", () => {
		const p = plan([sc("L1", "L"), sc("s1", "S"), sc("s2", "S")], slots2)
		expect(p.pool.flatMap((u) => u.ids).sort()).toEqual(["s1", "s2"])
	})

	it("places a pinned short on its compatible host and runs mutating scenarios last", () => {
		const p = plan([sc("w", "S", { needs: { org: "org2", mutates: true } }), sc("r", "S", { needs: { org: "org2" } })], slots2)
		const host = p.slots.find((s) => s.org === "org2")
		expect(host?.queue.flatMap((u) => u.ids)).toEqual(["r", "w"])
	})

	it("strands a scenario no slot can satisfy, and still plans the rest", () => {
		const p = plan([sc("x", "L", { needs: { org: "nope" } }), sc("y", "M", { needs: { org: "org1" } })], slots2)
		expect(p.stranded.map((u) => u.ids[0])).toEqual(["x"])
		expect(p.slots[0].queue.flatMap((u) => u.ids)).toEqual(["y"])
	})

	it("projects makespan as the busiest host plus one setup cost", () => {
		const p = plan([sc("L1", "L"), sc("L2", "L")], slots2)
		expect(p.projectedMakespanMin).toBe(25 + 3)
	})

	it("expands a model-axis scenario onto both families", () => {
		const p = plan([sc("pick", "M", { axes: { model: true } })], slots2)
		const placed = p.slots.flatMap((s) => s.queue.flatMap((u) => u.ids))
		expect(placed.sort()).toEqual(["pick@claude", "pick@mastra"])
	})
})

describe("redistribute", () => {
	it("moves a quarantined host's work to the pool and strands what only it could run", () => {
		const p = plan([sc("a", "M", { needs: { org: "org1" } }), sc("b", "M", { needs: { org: "org2" } })], slots2)
		const after = redistribute(p, "A")
		expect(after.slots.map((s) => s.id)).toEqual(["B"])
		expect(after.stranded.map((u) => u.ids[0])).toEqual(["a"])
	})

	it("rehomes a dead host's unpinned work", () => {
		const p = plan([sc("L1", "L"), sc("L2", "L")], slots2)
		const after = redistribute(p, "A")
		expect(after.pool.flatMap((u) => u.ids)).toHaveLength(1)
	})
})

describe("summarize", () => {
	const scenarios = [sc("a", "S"), sc("b", "M", { axes: { model: true } }), sc("c", "L")]

	it("counts declared scenarios and axis instances, and totals serial time with one setup", () => {
		const s = summarize(scenarios, ["org1", "org2"])
		expect(s.declared).toBe(3)
		expect(s.instances).toBe(4)
		expect([...s.byClass]).toEqual([
			["S", 1],
			["M", 2],
			["L", 1],
		])
		expect(s.serialMin).toBe(1 + 3 + 3 + 25 + 3)
	})

	it("projects a makespan per host count, shrinking as hosts are added", () => {
		const { options } = summarize(scenarios, ["org1", "org2"])
		expect(options.map((o) => o.hosts)).toEqual([1, 2, 3, 4])
		expect(options[1].makespanMin).toBeLessThan(options[0].makespanMin)
	})

	it("reports scenarios stranded at a host count that cannot satisfy their pins", () => {
		const { options } = summarize([sc("x", "S", { needs: { family: "mastra" } })], ["org1"])
		expect(options[0].stranded).toEqual(["x"])
		expect(options[1].stranded).toEqual([])
	})
})

describe("fixture slots", () => {
	it("gives every host a fixture all scenarios need, so the work spreads instead of piling on one host", () => {
		const scenarios = [
			sc("a", "L", { needs: { fixture: "npm" } }),
			sc("b", "L", { needs: { fixture: "npm" } }),
			sc("ci", "S", { needs: { hostless: true } }),
		]
		expect(sharedFixture(scenarios)).toBe("npm")
		expect(sharedFixture([...scenarios, sc("plain", "S")])).toBeUndefined()
		const { options } = summarize(scenarios, ["org1", "org2"])
		expect(options[1].makespanMin).toBeLessThan(options[0].makespanMin)
		expect(buildSlots(2, ["o"], ["npm"], "npm").map((s) => s.fixture)).toEqual(["npm", "npm"])
	})

	it("gives a pinned fixture to the last host so a fixture pin can be placed", () => {
		const slots = buildSlots(2, ["org1"], ["npm"])
		expect(slots.map((s) => s.fixture)).toEqual([undefined, "npm"])
		const p = plan([sc("setup", "L", { needs: { fixture: "npm" } })], slots)
		expect(p.stranded).toEqual([])
		expect(p.slots[1].queue).toHaveLength(1)
	})

	it("summarize derives fixtures from the scenarios, so a pin is not reported stranded", () => {
		const { options } = summarize([sc("setup", "L", { needs: { fixture: "npm" } })], ["org1"])
		expect(options.every((o) => o.stranded.length === 0)).toBe(true)
	})
})

describe("last", () => {
	it("sorts a consent-gated scenario after everything else on its host, even writers", () => {
		const p = plan(
			[
				sc("gate", "M", { estimateMin: 10, last: true, needs: { chain: "g" } }),
				sc("write", "M", { estimateMin: 10, needs: { mutates: true } }),
			],
			buildSlots(1, ["org1"]),
		)
		expect(p.slots[0].queue.map((u) => u.ids[0])).toEqual(["write", "gate"])
	})

	it("keeps a chain last when any member is last", () => {
		const units = toUnits([sc("a", "S", { needs: { chain: "c" } }), sc("b", "S", { last: true, needs: { chain: "c" } })])
		expect(units).toHaveLength(1)
		expect(units[0].last).toBe(true)
	})
})

describe("human host", () => {
	it("puts every human-bound scenario on one host, last in its queue", () => {
		const p = plan(
			[sc("auto", "M"), sc("gate", "M", { last: true }), sc("look", "S", { humanVerify: true }), sc("other", "L")],
			slots2,
		)
		const withHuman = p.slots.filter((s) => s.queue.some((u) => u.human))
		expect(withHuman).toHaveLength(1)
		expect(p.humanHost).toBe(withHuman[0].id)
		const q = withHuman[0].queue
		expect(q.slice(-2).every((u) => u.human)).toBe(true)
	})

	it("reports a human unit the chosen host cannot satisfy instead of splitting windows", () => {
		const p = plan(
			[sc("a", "S", { humanVerify: true, needs: { org: "org1" } }), sc("b", "S", { humanVerify: true, needs: { org: "org2" } })],
			slots2,
		)
		expect(p.slots.filter((s) => s.queue.some((u) => u.human))).toHaveLength(1)
		expect(p.humanConflicts).toHaveLength(1)
	})

	it("still runs a conflicting visual review on a compatible host, but strands a conflicting consent gate", () => {
		const p = plan(
			[sc("gate", "M", { last: true, needs: { org: "org1" } }), sc("look", "S", { humanVerify: true, needs: { org: "org2" } })],
			slots2,
		)
		expect(p.humanConflicts.flatMap((u) => u.ids)).toEqual(["look"])
		expect(p.slots.find((s) => s.org === "org2")?.queue.flatMap((u) => u.ids)).toEqual(["look"])
		const q = plan(
			[sc("g1", "M", { last: true, needs: { org: "org1" } }), sc("g2", "M", { last: true, needs: { org: "org2" } })],
			slots2,
		)
		expect(q.humanConflicts).toHaveLength(1)
		expect(q.slots.flatMap((s) => s.queue)).toHaveLength(1)
	})

	it("has no human host when nothing needs a person", () => {
		expect(plan([sc("a", "M")], slots2).humanHost).toBeNull()
	})

	it("never rehomes human units when their host dies", () => {
		const p = plan([sc("gate", "M", { last: true })], slots2)
		const after = redistribute(p, /** @type {string} */ (p.humanHost))
		expect(after.stranded.flatMap((u) => u.ids)).toEqual(["gate"])
		expect(after.humanHost).toBeNull()
	})
})

describe("deferToHuman", () => {
	it("re-queues a scenario that hit a runtime consent prompt on the human host, last", () => {
		const scenarios = [sc("gate", "M", { last: true }), sc("w", "M"), sc("surprise", "S")]
		const p = plan(scenarios, slots2)
		const after = deferToHuman(p, scenarios, "surprise")
		expect(after.conflict).toBe(false)
		const host = after.slots.find((s) => s.id === after.humanHost)
		expect(host?.queue.at(-1)?.ids).toEqual(["surprise"])
	})

	it("flags a conflict when the human host cannot satisfy the scenario's pins", () => {
		const scenarios = [sc("gate", "M", { last: true, needs: { org: "org1" } }), sc("x", "S", { needs: { org: "org2" } })]
		const after = deferToHuman(plan(scenarios, slots2), scenarios, "x")
		expect(after.conflict).toBe(true)
	})

	it("rejects an unknown scenario id", () => {
		expect(() => deferToHuman(plan([], slots2), [], "nope")).toThrow(/unknown scenario/)
	})
})

describe("validate", () => {
	const ok = (id, extra = {}) => sc(id, "S", { steps: ["do"], assert: ["log: x"], ...extra })

	it("accepts a complete scenario set", () => {
		expect(validate([ok("a")]).ok).toBe(true)
	})

	it("rejects a scenario with no assert, no steps, a bad class, or a duplicate id", () => {
		const r = validate([
			sc("a", "S", { steps: ["x"] }),
			sc("b", /** @type {any} */ ("Z"), { steps: ["x"], assert: ["y"] }),
			ok("c"),
			ok("c"),
		])
		expect(r.errors.join("\n")).toMatch(/a: no assert/)
		expect(r.errors.join("\n")).toMatch(/b: class must be/)
		expect(r.errors.join("\n")).toMatch(/c: duplicate id/)
	})

	it("fails a triage item no scenario covers, so afv-qe items are never dropped", () => {
		const r = validate([ok("a", { covers: ["author:1"] })], { items: ["author:1", "analyzer:HIGH:approval"] })
		expect(r.uncovered).toEqual(["analyzer:HIGH:approval"])
		expect(r.ok).toBe(false)
	})

	it("fails when a fired model or org dimension has no axis scenario", () => {
		expect(validate([ok("a")], { dims: ["model"] }).errors.join()).toMatch(/axes\.model/)
		expect(validate([ok("a", { axes: { model: true } })], { dims: ["model"] }).ok).toBe(true)
	})
})

describe("recommendHosts", () => {
	const opt = (/** @type {number} */ hosts, /** @type {number} */ makespanMin, stranded = /** @type {string[]} */ ([])) => ({
		hosts,
		makespanMin,
		stranded,
	})

	it("picks the fewest hosts within slack of the best, not the fastest", () => {
		expect(recommendHosts([opt(1, 60), opt(2, 34), opt(3, 31), opt(4, 30)])).toBe(2)
	})
	it("keeps adding hosts while each one still pays off", () => {
		expect(recommendHosts([opt(1, 90), opt(2, 50), opt(3, 30), opt(4, 29)])).toBe(3)
	})
	it("skips a host count that strands a scenario when another does not", () => {
		expect(recommendHosts([opt(1, 20, ["x"]), opt(2, 40)])).toBe(2)
	})
	it("still answers when every count strands something", () => {
		expect(recommendHosts([opt(1, 20, ["x"]), opt(2, 25, ["x"])])).toBe(1)
	})
	it("is exposed on summarize", () => {
		const s = summarize([sc("L1", "L"), sc("L2", "L")], ["org1", "org2"])
		expect(s.recommended).toBe(recommendHosts(s.options))
		expect(s.recommended).toBe(2)
	})
})
