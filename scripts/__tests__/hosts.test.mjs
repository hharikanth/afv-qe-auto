// @ts-check
// Unit tests for hosts.mjs: launch args, profile settings, fixture creation, and the guards that keep teardown inside its own root.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import {
	buildLaunchArgs,
	buildSettings,
	cleanEnv,
	defaultBin,
	isOurProcess,
	isUnderRoot,
	prepareSlot,
	QE_DEFAULT_COLOR,
	QE_PALETTE,
	resolveColor,
	slotPaths,
} from "../hosts.mjs"

/** @type {string[]} */
const tmp = []
const mkTmp = () => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "hosts-"))
	tmp.push(d)
	return d
}
afterEach(() => {
	for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe("cleanEnv", () => {
	it("drops VSCODE_ and ELECTRON_ vars so the host launches as Electron and not as the parent's window", () => {
		const env = cleanEnv(
			Object.fromEntries([
				["PATH", "/bin"],
				["HOME", "/h"],
				["ELECTRON_RUN_AS_NODE", "1"],
				["VSCODE_IPC_HOOK", "/x"],
				["VSCODE_PID", "9"],
			]),
		)
		expect(Object.keys(env)).toEqual(["PATH", "HOME"])
	})
})

describe("buildLaunchArgs", () => {
	it("isolates profile + extensions, opens the CDP port, and disables clashing extensions", () => {
		const a = buildLaunchArgs({ port: 9333, profile: "/p", extDir: "/e", workspace: "/w.code-workspace" })
		expect(a).toContain("--remote-debugging-port=9333")
		expect(a[a.indexOf("--user-data-dir") + 1]).toBe("/p")
		expect(a[a.indexOf("--extensions-dir") + 1]).toBe("/e")
		expect(a.filter((x) => x === "--disable-extension")).toHaveLength(3)
		expect(a.at(-1)).toBe("/w.code-workspace")
	})
})

describe("buildSettings", () => {
	it("always logs and keeps workspace trust on; flags add the orchestrate settings", () => {
		const base = buildSettings({})
		expect(base["security.workspace.trust.enabled"]).toBe(true)
		expect(base["salesforce.einsteinForDevelopers.advanced.debugLogging"]).toBe(true)
		expect(base["salesforce.einsteinForDevelopers.orchestrate.enabled"]).toBeUndefined()
		const full = buildSettings({ orchestrate: true, verify: true })
		expect(full["salesforce.einsteinForDevelopers.orchestrate.enabled"]).toBe(true)
		expect(full["salesforce.einsteinForDevelopers.orchestrate.verifyWithModel"]).toBe(true)
	})
})

describe("QE window border", () => {
	it("defaults to blue whatever flags a slot runs with", () => {
		for (const o of [{}, { orchestrate: true, verify: true }]) {
			const colors = buildSettings(o)["workbench.colorCustomizations"]
			expect(colors["window.activeBorder"]).toBe(QE_DEFAULT_COLOR)
			expect(colors["window.inactiveBorder"]).toBe(QE_DEFAULT_COLOR)
		}
		expect(QE_DEFAULT_COLOR).toBe(QE_PALETTE.blue)
	})
	it("paints the chosen colour on the window border and every chrome edge", () => {
		const colors = buildSettings({ color: "green" })["workbench.colorCustomizations"]
		expect(new Set(Object.values(colors))).toEqual(new Set([QE_PALETTE.green]))
		expect(Object.keys(colors)).toContain("titleBar.border")
	})
})

describe("resolveColor", () => {
	it("falls back to blue for no input", () => {
		expect(resolveColor()).toBe(QE_PALETTE.blue)
		expect(resolveColor("  ")).toBe(QE_PALETTE.blue)
	})
	it("accepts a palette name in any case and ignores surrounding space", () => {
		expect(resolveColor("Purple")).toBe("#B39DDB")
		expect(resolveColor(" ORANGE ")).toBe("#D35400")
	})
	it("accepts a short or long hex and normalizes its case", () => {
		expect(resolveColor("#abc")).toBe("#ABC")
		expect(resolveColor("#ff8800")).toBe("#FF8800")
	})
	it("keeps one shade per colour, so shaded names are not accepted", () => {
		expect(Object.keys(QE_PALETTE)).toEqual(["blue", "purple", "green", "orange"])
		expect(() => resolveColor("dark green")).toThrow(/unknown colour/)
		expect(() => resolveColor("light purple")).toThrow(/unknown colour/)
		expect(() => resolveColor("yellow")).toThrow(/unknown colour/)
		expect(() => resolveColor("red")).toThrow(/unknown colour/)
	})
	it("rejects an unknown name or a malformed hex, listing the palette", () => {
		expect(() => resolveColor("chartreuse")).toThrow(/unknown colour "chartreuse".*blue/)
		expect(() => resolveColor("#12")).toThrow(/unknown colour/)
		expect(() => resolveColor("#gggggg")).toThrow(/unknown colour/)
	})
})

describe("teardown guards", () => {
	it("only allows deleting strictly inside the run root", () => {
		expect(isUnderRoot("/r/slots/A", "/r")).toBe(true)
		expect(isUnderRoot("/r", "/r")).toBe(false)
		expect(isUnderRoot("/r/../etc", "/r")).toBe(false)
		expect(isUnderRoot("/other", "/r")).toBe(false)
	})
	it("treats a pid as ours only while its command line names our profile", () => {
		expect(isOurProcess("Code --user-data-dir /r/slots/A/profile", "/r/slots/A/profile")).toBe(true)
		expect(isOurProcess("Code --user-data-dir /Users/me/Library", "/r/slots/A/profile")).toBe(false)
		expect(isOurProcess("", "/r/slots/A/profile")).toBe(false)
	})
})

/** Offline stand-in for `npm install --package-lock-only`. @param {string} cwd */
const stubLock = (cwd) => fs.writeFileSync(path.join(cwd, "package-lock.json"), "{}\n")

describe("prepareSlot", () => {
	it("writes a git-initialized sfdx fixture targeting the org, with no packageManager pin", () => {
		const root = mkTmp()
		const p = prepareSlot({ root, slot: "A", org: "my-org", npm: true, orchestrate: true, lock: stubLock })
		expect(JSON.parse(fs.readFileSync(path.join(p.project, ".sf", "config.json"), "utf8"))["target-org"]).toBe("my-org")
		expect(fs.existsSync(path.join(p.project, "sfdx-project.json"))).toBe(true)
		expect(fs.existsSync(path.join(p.project, ".git"))).toBe(true)
		const pkg = JSON.parse(fs.readFileSync(path.join(p.project, "package.json"), "utf8"))
		expect(pkg.packageManager).toBeUndefined()
		expect(pkg.devDependencies).toEqual({ "is-number": "7.0.0" })
		const tracked = execFileSync("git", ["ls-files"], { cwd: p.project, encoding: "utf8" })
		expect(tracked.split(/\r?\n/)).toContain("package-lock.json")
		const settings = JSON.parse(fs.readFileSync(path.join(p.profile, "User", "settings.json"), "utf8"))
		expect(settings["salesforce.einsteinForDevelopers.orchestrate.enabled"]).toBe(true)
	})
	it("omits the npm manifest by default so the setup gate stays off", () => {
		const root = mkTmp()
		const p = prepareSlot({ root, slot: "B", org: "o", git: false })
		expect(fs.existsSync(path.join(p.project, "package.json"))).toBe(false)
		expect(fs.existsSync(path.join(p.project, "package-lock.json"))).toBe(false)
	})
	it("writes the chosen colour into the profile settings", () => {
		const p = prepareSlot({ root: mkTmp(), slot: "C", org: "o", git: false, color: "purple" })
		const settings = JSON.parse(fs.readFileSync(path.join(p.profile, "User", "settings.json"), "utf8"))
		expect(settings["workbench.colorCustomizations"]["window.activeBorder"]).toBe(QE_PALETTE.purple)
	})
})

describe("prepare CLI", () => {
	const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "hosts.mjs")
	const border = (/** @type {string} */ root, /** @type {string} */ slot) =>
		JSON.parse(fs.readFileSync(path.join(root, "slots", slot, "profile", "User", "settings.json"), "utf8"))[
			"workbench.colorCustomizations"
		]["window.activeBorder"]
	it("threads --color through to the profile and defaults to blue without it", () => {
		const root = mkTmp()
		execFileSync(process.execPath, [script, "prepare", "--root", root, "--slot", "A", "--org", "o", "--color", "orange"], {
			stdio: "ignore",
		})
		execFileSync(process.execPath, [script, "prepare", "--root", root, "--slot", "B", "--org", "o"], { stdio: "ignore" })
		expect(border(root, "A")).toBe(QE_PALETTE.orange)
		expect(border(root, "B")).toBe(QE_DEFAULT_COLOR)
	})
	it("exits non-zero on an unknown colour", () => {
		expect(() =>
			execFileSync(
				process.execPath,
				[script, "prepare", "--root", mkTmp(), "--slot", "A", "--org", "o", "--color", "chartreuse"],
				{ stdio: "ignore" },
			),
		).toThrow()
	})
})

describe("paths and bin", () => {
	it("keeps each slot's profile, project and state separate", () => {
		const a = slotPaths("/r", "A")
		const b = slotPaths("/r", "B")
		expect(new Set([a.profile, a.project, a.state, b.profile, b.project, b.state]).size).toBe(6)
	})
	it("defaults to the stable VS Code binary", () => {
		expect(defaultBin()).toContain("Visual Studio Code.app")
		expect(defaultBin("code-insiders")).toContain("Insiders")
	})
})
