// @ts-check
// Unit tests for permissions.mjs: what would block an unattended run, without asking about anything that already works.
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
	covers,
	deniedRequirements,
	loadDenyRules,
	onPath,
	parseRule,
	portFree,
	REQUIREMENTS,
	runRootWritable,
} from "../permissions.mjs"

/** @template T @param {(dir: string) => T | Promise<T>} fn */
const withTmp = async (fn) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "afv-perm-"))
	try {
		return await fn(dir)
	} finally {
		fs.rmSync(dir, { recursive: true, force: true })
	}
}

describe("parseRule", () => {
	it("splits a tool and its spec, and treats a bare name as the whole tool", () => {
		expect(parseRule("Bash(gh pr *)")).toEqual({ tool: "Bash", spec: "gh pr *" })
		expect(parseRule("Bash")).toEqual({ tool: "Bash" })
	})
})

describe("covers", () => {
	it("matches command wildcards and the legacy prefix:* form", () => {
		expect(covers("Bash(gh pr *)", "Bash", "gh pr view 1 --json x")).toBe(true)
		expect(covers("Bash(gh pr:*)", "Bash", "gh pr view 1")).toBe(true)
		expect(covers("Bash(gh pr *)", "Bash", "gh api repos/x")).toBe(false)
	})
	it("lets a bare tool name cover every use, and Write cover Edit", () => {
		expect(covers("Bash", "Bash", "anything at all")).toBe(true)
		expect(covers("Write(//tmp/qe-*)", "Edit", "//tmp/qe-body.md")).toBe(true)
	})
	it("stops a single * at a slash in a path but lets ** cross it", () => {
		expect(covers("Edit(//tmp/qe-*)", "Edit", "//tmp/qe-body.md")).toBe(true)
		expect(covers("Edit(//tmp/qe-*)", "Edit", "//tmp/qe-x/deep.md")).toBe(false)
		expect(covers("Edit(//private/tmp/afv-qe-auto/**)", "Edit", "//private/tmp/afv-qe-auto/results/a.json")).toBe(true)
	})
	it("does not let regex metacharacters in a rule widen the match", () => {
		expect(covers("Bash(node a.b *)", "Bash", "node aXb c")).toBe(false)
	})
	it("has a sample every requirement's own rule covers, so a matching deny always reports it", () => {
		for (const r of REQUIREMENTS) expect(covers(r.rule, parseRule(r.rule).tool, r.sample), r.id).toBe(true)
	})
})

describe("deniedRequirements", () => {
	it("reports nothing when no deny rule exists, whatever is or is not allowed", () => {
		expect(deniedRequirements([])).toEqual([])
	})
	it("reports each requirement a deny rule blocks", () => {
		expect(deniedRequirements(["Bash(unzip *)"]).map((d) => d.id)).toEqual(["unzip"])
		expect(deniedRequirements(["Bash"]).length).toBeGreaterThan(5)
	})
	it("ignores a rule only a declined grant needs", () => {
		const deny = ["Bash(pnpm test:e2e:apply-afv-perms *)"]
		expect(deniedRequirements(deny).map((d) => d.id)).toEqual(["apply-perms"])
		expect(deniedRequirements(deny, { declined: ["c"] })).toEqual([])
	})
})

describe("loadDenyRules", () => {
	it("merges deny rules from user and project settings and tolerates missing or broken files", () =>
		withTmp((dir) => {
			const home = path.join(dir, "home")
			const cwd = path.join(dir, "proj")
			fs.mkdirSync(path.join(home, ".claude"), { recursive: true })
			fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true })
			fs.writeFileSync(path.join(home, ".claude", "settings.json"), '{"permissions":{"deny":["A"],"allow":["Z"]}}')
			fs.writeFileSync(path.join(cwd, ".claude", "settings.local.json"), "{ not json")
			fs.writeFileSync(path.join(cwd, ".claude", "settings.json"), '{"permissions":{"deny":["B"]}}')
			expect(loadDenyRules(cwd, home)).toEqual(["A", "B"])
		}))
})

describe("machine probes", () => {
	it("finds an executable on PATH and not a missing one", () =>
		withTmp((dir) => {
			const bin = path.join(dir, "tool")
			fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 })
			expect(onPath("tool", dir)).toBe(true)
			expect(onPath("nope", dir)).toBe(false)
		}))
	it("reports a run root it can create and write, and one it cannot", () =>
		withTmp((dir) => {
			expect(runRootWritable(path.join(dir, "run"))).toBe(true)
			const file = path.join(dir, "afile")
			fs.writeFileSync(file, "")
			expect(runRootWritable(path.join(file, "run"))).toBe(false)
		}))
	it("reports a port in use as not free", async () => {
		const srv = net.createServer()
		await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(undefined)))
		const { port } = /** @type {net.AddressInfo} */ (srv.address())
		expect(await portFree(port)).toBe(false)
		await new Promise((r) => srv.close(() => r(undefined)))
		expect(await portFree(port)).toBe(true)
	})
})
