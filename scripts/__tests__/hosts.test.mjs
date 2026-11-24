// @ts-check
// Unit tests for hosts.mjs: launch args, profile settings, fixture creation, and the guards that keep teardown inside its own root.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
	buildLaunchArgs,
	buildSettings,
	cleanEnv,
	defaultBin,
	isOurProcess,
	isUnderRoot,
	prepareSlot,
	QE_BORDER_COLOR,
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
	it("paints the window border dark yellow whatever flags a slot runs with", () => {
		for (const o of [{}, { orchestrate: true, verify: true }]) {
			const colors = buildSettings(o)["workbench.colorCustomizations"]
			expect(colors["window.activeBorder"]).toBe(QE_BORDER_COLOR)
			expect(colors["window.inactiveBorder"]).toBe(QE_BORDER_COLOR)
		}
		expect(QE_BORDER_COLOR).toBe("#B8860B")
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
