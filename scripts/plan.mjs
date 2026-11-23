#!/usr/bin/env node
// @ts-check
// Scenario placement for afv-qe-auto: classify duration, size the host pool, pin scenarios to compatible hosts, spread long ones, pool the short ones. See SKILL.md.
// Pure functions + a thin CLI; no I/O beyond os for the preflight.
//
// Usage:
//   plan.mjs preflight [--hosts N]                       # recommended cap + clamped host count
//   plan.mjs plan --scenarios s.json --slots slots.json  # placement JSON (queues, pool, stranded, projected makespan)
//   plan.mjs summary --scenarios s.json --orgs a,b [--cap N]  # counts + serial time + makespan per host count
//   plan.mjs slots --hosts N --orgs a,b [--fixtures npm] [--fixture-all npm]  # slot table: org × model-family, same-org hosts differ in family; --fixture-all gives every host the fixture all scenarios need
//   plan.mjs validate --scenarios s.json [--items items.json] [--dims model,org,deps]  # schema + coverage gate for the compiled scenarios
//   plan.mjs defer --plan p.json --scenarios s.json --id ID             # re-queue a scenario that hit a consent prompt onto the human host
import fs from "node:fs"
import os from "node:os"
import { fileURLToPath } from "node:url"
import { parseArgs } from "./cdp.mjs"

export const MAX_HOSTS = 4
export const DEFAULT_HOSTS = 2
const GB_PER_HOST = 2
const CORES_PER_HOST = 3
/** Minutes of one-time cost per used host: launch, trust, org connect, first load. */
export const SETUP_MIN = 3
/** At or above this a scenario gets a dedicated host immediately instead of joining the pool. */
export const LONG_MIN = 8
export const DEFAULT_WALL_CLOCK_MIN = 90

/** Base minutes and time-budget cap per duration class. */
export const CLASSES = new Map([
	["S", { base: 1, cap: 5 }],
	["M", { base: 3, cap: 12 }],
	["L", { base: 25, cap: 60 }],
])

/** @param {Class} c */
const classOf = (c) => /** @type {{ base: number, cap: number }} */ (CLASSES.get(c))

/** @typedef {"S" | "M" | "L"} Class */
/** @typedef {"claude" | "mastra"} Family */
/**
 * @typedef {object} Scenario
 * @property {string} id
 * @property {Class} class
 * @property {number} [estimateMin] overrides the class base
 * @property {{ org?: string, family?: Family, fixture?: string, mutates?: boolean, freshSession?: boolean, chain?: string, hostless?: boolean }} [needs]
 * @property {{ model?: boolean, org?: boolean }} [axes] expand into one instance per family / org present in the slots
 * @property {boolean} [baseline] has a before→after observable (run once on the released build)
 * @property {boolean} [humanVerify] agent records a provisional verdict; the human host stays open for an optional review
 * @property {boolean} [last] ends at a consent prompt only the human may answer; runs last, on the human host, and is PENDING-HUMAN until decided
 * @property {string[]} [covers] ids of the afv-qe triage items (author checklist, analyzer gap, WI repro, runbook row) this scenario exercises
 * @property {string[]} [steps]
 * @property {string[]} [assert]
 */
/** @typedef {{ id: string, org: string, family: Family, fixture?: string }} Slot */

/** Half of RAM is usable (os.freemem undercounts reclaimable cache on macOS); `requested` is clamped into [1, cap]. @param {{ totalMemGB?: number, cores?: number, requested?: number }} [o] */
export function preflight({ totalMemGB = os.totalmem() / 2 ** 30, cores = os.cpus().length, requested } = {}) {
	const cap = Math.max(1, Math.min(MAX_HOSTS, Math.floor(totalMemGB / 2 / GB_PER_HOST), Math.floor(cores / CORES_PER_HOST)))
	const want = requested ?? DEFAULT_HOSTS
	const hosts = Math.max(1, Math.min(want, cap))
	return { cap, hosts, clamped: hosts !== want }
}

/** Hosts alternate org first, then flip family each lap, so same-org hosts never share a model family; each fixture a scenario pins goes to a host counted from the last, except one every scenario needs (`everywhere`), which every host carries so the work can spread. @param {number} hosts @param {string[]} orgs @param {string[]} [fixtures] @param {string} [everywhere] @returns {Slot[]} */
export function buildSlots(hosts, orgs, fixtures = [], everywhere = undefined) {
	return Array.from({ length: hosts }, (_, i) => {
		const o = i % orgs.length
		const round = Math.floor(i / orgs.length)
		return {
			id: String.fromCharCode(65 + i),
			org: orgs[o],
			family: /** @type {Family} */ ((o + round) % 2 === 0 ? "claude" : "mastra"),
			fixture: everywhere ?? fixtures[hosts - 1 - i],
		}
	})
}

/** The fixture every hosted scenario needs, if there is one; hostless scenarios place nowhere so they do not count. @param {Scenario[]} scenarios */
export function sharedFixture(scenarios) {
	const hosted = scenarios.filter((s) => !s.needs?.hostless)
	const first = hosted[0]?.needs?.fixture
	return first && hosted.every((s) => s.needs?.fixture === first) ? first : undefined
}

/** @param {Scenario} s */
export const estimate = (s) => s.estimateMin ?? classOf(s.class).base

/** Per-scenario time budget: twice the estimate, capped by class so a hung L can't eat the run. @param {Scenario} s */
export const budget = (s) => Math.min(estimate(s) * 2, classOf(s.class).cap)

/** One instance per model family / org the slots cover when the scenario fires that axis; a `hostless` scenario (CI evidence, no dev host) is the lead's and never placed. @param {Scenario[]} scenarios @param {Slot[]} slots @returns {Scenario[]} */
export function expandAxes(scenarios, slots) {
	const families = [...new Set(slots.map((s) => s.family))]
	const orgs = [...new Set(slots.map((s) => s.org))]
	return scenarios
		.filter((s) => !s.needs?.hostless)
		.flatMap((s) => {
			/** @type {Scenario[]} */
			let out = [s]
			if (s.axes?.model)
				out = out.flatMap((x) => families.map((family) => ({ ...x, id: `${x.id}@${family}`, needs: { ...x.needs, family } })))
			if (s.axes?.org) out = out.flatMap((x) => orgs.map((org) => ({ ...x, id: `${x.id}@${org}`, needs: { ...x.needs, org } })))
			return out
		})
}

/** @typedef {{ ids: string[], minutes: number, needs: NonNullable<Scenario["needs"]>, long: boolean, mutates: boolean, last: boolean, human: boolean }} Unit */

/** Scenarios that need a person (consent prompt or optional visual review) all share one host so a single window is left open. @param {Scenario} s */
export const needsHuman = (s) => !!(s.last || s.humanVerify)

/** Scenarios sharing a `chain` run in order on one host, so they merge into one unit; pins merge too. @param {Scenario[]} instances @returns {Unit[]} */
export function toUnits(instances) {
	/** @type {Map<string, Unit>} */
	const chains = new Map()
	/** @type {Unit[]} */
	const units = []
	for (const s of instances) {
		const needs = s.needs ?? {}
		const key = needs.chain
		const existing = key ? chains.get(key) : undefined
		if (existing) {
			existing.ids.push(s.id)
			existing.minutes += estimate(s)
			existing.needs = { ...existing.needs, ...needs }
			existing.mutates ||= !!needs.mutates
			existing.last ||= !!s.last
			existing.human ||= needsHuman(s)
			existing.long = existing.minutes >= LONG_MIN
			continue
		}
		const u = {
			ids: [s.id],
			minutes: estimate(s),
			needs: { ...needs },
			long: estimate(s) >= LONG_MIN,
			mutates: !!needs.mutates,
			last: !!s.last,
			human: needsHuman(s),
		}
		units.push(u)
		if (key) chains.set(key, u)
	}
	return units
}

/** @param {Unit} u @param {Slot} s */
export function fits(u, s) {
	const n = u.needs
	return (!n.org || n.org === s.org) && (!n.family || n.family === s.family) && (!n.fixture || n.fixture === s.fixture)
}

/** @param {{ load: number, longs: number, queue: Unit[] }} host @param {Unit} u @param {boolean} long */
function place(host, u, long) {
	host.queue.push(u)
	host.load += u.minutes
	if (long) host.longs++
}

/** The one slot every human-bound unit shares: compatible with the most of them, then least loaded; the rest are reported as conflicts instead of split across windows. @param {{ slot: Slot, load: number }[]} state @param {Unit[]} humanUnits */
function pickHumanHost(state, humanUnits) {
	const scored = state
		.map((s) => ({ s, fit: humanUnits.filter((u) => fits(u, s.slot)).length }))
		.sort((a, b) => b.fit - a.fit || a.s.load - b.s.load)
	return scored[0]?.fit ? scored[0].s : undefined
}

/**
 * Long units first, each to the compatible host with the fewest long units (then least load) so long work spreads;
 * pinned shorts to their least-loaded compatible host; unpinned shorts stay in the pool for any idle host.
 * Human-bound units (consent prompt or optional visual review) all land on ONE host, last in its queue, so one window stays open for the person.
 * @param {Scenario[]} scenarios @param {Slot[]} slots
 */
export function plan(scenarios, slots) {
	const units = toUnits(expandAxes(scenarios, slots))
	const state = slots.map((slot) => ({ slot, load: 0, longs: 0, queue: /** @type {Unit[]} */ ([]) }))
	/** @type {Unit[]} */
	const stranded = []
	/** @type {Unit[]} */
	const pool = []
	const humanUnits = units.filter((u) => u.human)
	const humanHost = pickHumanHost(state, humanUnits)
	/** Human units the chosen host cannot take; reported, never split across windows. @type {Unit[]} */
	const humanConflicts = []
	/** A conflicting visual review still runs automated (agent-scored) on a compatible host; only a consent-gated unit truly needs the window. @type {Unit[]} */
	const demoted = []
	for (const u of humanUnits) {
		if (humanHost && fits(u, humanHost.slot)) place(humanHost, u, u.long)
		else {
			humanConflicts.push(u)
			if (!u.last) demoted.push({ ...u, human: false })
		}
	}
	const rest = [...units.filter((u) => !u.human), ...demoted]
	/** @param {Unit} u */
	const compatible = (u) => state.filter((s) => fits(u, s.slot))
	const pinned = (/** @type {Unit} */ u) => compatible(u).length < slots.length
	const longs = rest.filter((u) => u.long).sort((a, b) => b.minutes - a.minutes)
	const shorts = rest.filter((u) => !u.long).sort((a, b) => b.minutes - a.minutes)
	for (const u of longs) {
		const target = compatible(u).sort((a, b) => a.longs - b.longs || a.load - b.load)[0]
		if (target) place(target, u, true)
		else stranded.push(u)
	}
	for (const u of shorts) {
		if (!pinned(u)) {
			pool.push(u)
			continue
		}
		const target = compatible(u).sort((a, b) => a.load - b.load)[0]
		if (target) place(target, u, false)
		else stranded.push(u)
	}
	const projected = state.map((s) => ({ ...s, load: s.load }))
	for (const u of pool) projected.sort((a, b) => a.load - b.load)[0].load += u.minutes
	const used = projected.filter((s) => s.load > 0).length
	for (const s of state)
		s.queue.sort(
			(a, b) => Number(a.human) - Number(b.human) || Number(a.last) - Number(b.last) || Number(a.mutates) - Number(b.mutates),
		)
	return {
		slots: state.map((s) => ({ ...s.slot, estimatedMin: s.load, queue: s.queue })),
		pool,
		stranded,
		humanHost: humanHost?.slot.id ?? null,
		humanConflicts,
		projectedMakespanMin: Math.max(0, ...projected.map((s) => s.load)) + (used ? SETUP_MIN : 0),
	}
}

/** @typedef {ReturnType<typeof plan>} Plan */

/**
 * A scenario that hit an unexpected consent prompt, or exhausted its retry budget for an environmental reason, re-runs from the top on the human host
 * after everything else, so the person finishes it in the same window as the rest. Returns the plan unchanged plus `conflict: true` when that host cannot satisfy its pins.
 * @param {Plan} p @param {Scenario[]} scenarios @param {string} id
 */
export function deferToHuman(p, scenarios, id) {
	const scenario = scenarios.find((s) => s.id === id || id.startsWith(`${s.id}@`))
	if (!scenario) throw new Error(`unknown scenario ${id}`)
	const [u] = toUnits([{ ...scenario, id, last: true }])
	const host =
		p.slots.find((s) => s.id === p.humanHost) ??
		p.slots.filter((s) => fits(u, s)).sort((a, b) => a.estimatedMin - b.estimatedMin)[0]
	if (!host || !fits(u, host)) return { ...p, humanConflicts: [...p.humanConflicts, u], conflict: true }
	host.queue.push(u)
	host.estimatedMin += u.minutes
	return { ...p, humanHost: host.id, conflict: false }
}

/** Share of the best makespan a smaller host count may exceed and still win, so a 4th host is not recommended for a few minutes. */
const RECOMMEND_SLACK = 1.15

/** The fewest hosts that finish within slack of the best, ignoring counts that strand a scenario unless every count does. @param {{ hosts: number, makespanMin: number, stranded: string[] }[]} options */
export function recommendHosts(options) {
	const clean = options.filter((o) => o.stranded.length === 0)
	const pool = clean.length ? clean : options
	const best = Math.min(...pool.map((o) => o.makespanMin))
	return pool.find((o) => o.makespanMin <= best * RECOMMEND_SLACK)?.hosts ?? 1
}

/**
 * Facts for the "how many hosts?" question: scenario counts, serial time on one host, and the projected makespan per host count.
 * Instances are counted over the widest slot layout so every model-family / org axis is covered, and `serialMin` assumes one host switches between them.
 * @param {Scenario[]} scenarios @param {string[]} orgs @param {number} [cap]
 */
export function summarize(scenarios, orgs, cap = MAX_HOSTS) {
	const fixtures = [...new Set(scenarios.flatMap((s) => (s.needs?.fixture ? [s.needs.fixture] : [])))]
	const instances = expandAxes(scenarios, buildSlots(MAX_HOSTS, orgs))
	/** @type {Map<string, number>} */
	const byClass = new Map()
	for (const s of instances) byClass.set(s.class, (byClass.get(s.class) ?? 0) + 1)
	const serialMin = instances.reduce((sum, s) => sum + estimate(s), 0) + SETUP_MIN
	const options = Array.from({ length: Math.max(1, cap) }, (_, i) => {
		const p = plan(scenarios, buildSlots(i + 1, orgs, fixtures, sharedFixture(scenarios)))
		return { hosts: i + 1, makespanMin: p.projectedMakespanMin, stranded: p.stranded.flatMap((u) => u.ids) }
	})
	return {
		declared: scenarios.length,
		instances: instances.length,
		byClass,
		serialMin,
		options,
		recommended: recommendHosts(options),
	}
}

/** A quarantined host's queue moves to the pool; units pinned only to it become stranded. @param {ReturnType<typeof plan>} p @param {string} deadId */
export function redistribute(p, deadId) {
	const dead = p.slots.find((s) => s.id === deadId)
	const alive = p.slots.filter((s) => s.id !== deadId)
	const orphans = dead?.queue ?? []
	// Human units stay tied to the one open window; a dead human host leaves them stranded for the person to decide.
	const rehomed = orphans.filter((u) => !u.human && alive.some((s) => fits(u, s)))
	const stranded = orphans.filter((u) => !rehomed.includes(u))
	return {
		...p,
		slots: alive,
		pool: [...p.pool, ...rehomed].sort((a, b) => b.minutes - a.minutes),
		stranded: [...p.stranded, ...stranded],
		humanHost: p.humanHost === deadId ? null : p.humanHost,
	}
}

const SCENARIO_CLASSES = new Set(CLASSES.keys())

/**
 * Gate between Step B (compile) and Step C (plan): a scenario without a mechanism assert, a duplicate id, an unknown class,
 * a triage item no scenario covers, or a fired test dimension no scenario exercises each fail the run before any host launches.
 * @param {Scenario[]} scenarios @param {{ items?: string[], dims?: string[] }} [o]
 */
export function validate(scenarios, { items = [], dims = [] } = {}) {
	/** @type {string[]} */
	const errors = []
	const seen = new Set()
	for (const s of scenarios) {
		if (!s.id) errors.push("a scenario has no id")
		else if (seen.has(s.id)) errors.push(`${s.id}: duplicate id`)
		seen.add(s.id)
		if (!SCENARIO_CLASSES.has(s.class)) errors.push(`${s.id}: class must be S, M or L`)
		if (!s.steps?.length) errors.push(`${s.id}: no steps`)
		if (!s.assert?.length) errors.push(`${s.id}: no assert (a scenario with no check cannot fail)`)
		if (s.last && !s.humanVerify && s.needs?.mutates === undefined)
			errors.push(`${s.id}: a consent-gated scenario must declare needs.mutates`)
	}
	const covered = new Set(scenarios.flatMap((s) => s.covers ?? []))
	const uncovered = items.filter((i) => !covered.has(i))
	for (const i of uncovered) errors.push(`triage item ${i} has no scenario (afv-qe items are never dropped)`)
	for (const d of dims) {
		if ((d === "model" || d === "org") && !scenarios.some((s) => s.axes?.[d]))
			errors.push(`dimension ${d} fired but no scenario sets axes.${d}`)
	}
	return { ok: errors.length === 0, errors, uncovered }
}

/** @param {string[]} argv */
function main(argv) {
	const [cmd, ...args] = argv
	const { flags } = parseArgs(args)
	if (cmd === "preflight")
		return console.log(JSON.stringify(preflight({ requested: flags.hosts ? Number(flags.hosts) : undefined })))
	if (cmd === "slots") {
		const fixtures = (flags.fixtures || "").split(",").filter(Boolean)
		const everywhere = flags["fixture-all"]
		return console.log(
			JSON.stringify(buildSlots(Number(flags.hosts || DEFAULT_HOSTS), flags.orgs.split(","), fixtures, everywhere)),
		)
	}
	if (cmd === "summary") {
		const scenarios = JSON.parse(fs.readFileSync(flags.scenarios, "utf8"))
		const out = summarize(scenarios, flags.orgs.split(","), flags.cap ? Number(flags.cap) : undefined)
		return console.log(JSON.stringify({ ...out, byClass: Object.fromEntries(out.byClass) }, null, 2))
	}
	if (cmd === "plan") {
		const read = (/** @type {string} */ f) => JSON.parse(fs.readFileSync(f, "utf8"))
		return console.log(JSON.stringify(plan(read(flags.scenarios), read(flags.slots)), null, 2))
	}
	if (cmd === "validate") {
		const read = (/** @type {string} */ f) => JSON.parse(fs.readFileSync(f, "utf8"))
		const r = validate(read(flags.scenarios), {
			items: flags.items ? read(flags.items) : [],
			dims: (flags.dims || "").split(",").filter(Boolean),
		})
		console.log(JSON.stringify(r, null, 2))
		if (!r.ok) process.exit(1)
		return
	}
	if (cmd === "defer") {
		const read = (/** @type {string} */ f) => JSON.parse(fs.readFileSync(f, "utf8"))
		return console.log(JSON.stringify(deferToHuman(read(flags.plan), read(flags.scenarios), flags.id), null, 2))
	}
	throw new Error("usage: plan.mjs preflight|slots|plan|summary|validate|defer — see header")
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		main(process.argv.slice(2))
	} catch (e) {
		console.error(e instanceof Error ? e.message : String(e))
		process.exit(1)
	}
}
