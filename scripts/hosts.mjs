#!/usr/bin/env node
// @ts-check
// Lifecycle for isolated QE hosts: prepare a throwaway project + profile, launch with a CDP port, tear down only what this run started. See SKILL.md.
// Dependency-free; every kill is gated on a recorded pid whose command line still names our profile, so a user's own VS Code is never touched.
//
// Usage:
//   hosts.mjs prepare  --root R --slot A --org ALIAS [--npm] [--orchestrate] [--verify] [--color NAME|#HEX]
//   hosts.mjs launch   --root R --slot A --port P --ext-dir DIR [--bin PATH]
//   hosts.mjs status   --root R
//   hosts.mjs teardown --root R [--keep A,B]     # kills + deletes dirs for every slot not kept; evidence/ survives
import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "./cdp.mjs"

const EVIDENCE_DIR = "evidence"
const STATE_DIR = "state"
const READY_TIMEOUT_MS = 90_000
const KILL_GRACE_MS = 5_000

/** @param {string} root @param {string} slot */
export const slotPaths = (root, slot) => ({
	profile: path.join(root, "slots", slot, "profile"),
	project: path.join(root, "slots", slot, "project"),
	workspace: path.join(root, "slots", slot, "project", "afv-qe.code-workspace"),
	state: path.join(root, STATE_DIR, `${slot}.json`),
})

/** Default macOS app binary for the driven IDE; override with --bin elsewhere. @param {string} [ide] */
export function defaultBin(ide = "code") {
	return ide === "code-insiders"
		? "/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Electron"
		: "/Applications/Visual Studio Code.app/Contents/MacOS/Code"
}

/** Drop inherited VSCODE_ and ELECTRON_ vars: ELECTRON_RUN_AS_NODE turns the binary into plain Node, and VSCODE_IPC_HOOK would attach to the user's own window. @param {NodeJS.ProcessEnv} env */
export function cleanEnv(env) {
	return Object.fromEntries(Object.entries(env).filter(([k]) => !/^(VSCODE_|ELECTRON_)/.test(k)))
}

/** Launch flags: isolated profile + extensions dir + CDP port, and the three extensions that clash with AFV disabled. @param {{ port: number, profile: string, extDir: string, workspace: string }} o */
export function buildLaunchArgs({ port, profile, extDir, workspace }) {
	return [
		"--new-window",
		`--remote-debugging-port=${port}`,
		"--user-data-dir",
		profile,
		"--extensions-dir",
		extDir,
		"--disable-extension",
		"salesforce.salesforcedx-vscode-metadata-visualizer",
		"--disable-extension",
		"salesforce.salesforcedx-metadata-visualizer-vscode",
		"--disable-extension",
		"salesforce.agentforce-vibes-autocomplete",
		workspace,
	]
}

/** Named colours a person can pick for the QE window border; blue is the default. */
export const QE_PALETTE = {
	blue: "#1F6FEB",
	purple: "#B39DDB",
	green: "#1E7B34",
	orange: "#D35400",
}
export const QE_DEFAULT_COLOR = QE_PALETTE.blue

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i

/** A palette name (case-insensitive, spaces or dashes) or a `#rgb`/`#rrggbb` hex to a hex; empty means the blue default and anything else throws, so a typo never paints the wrong colour. @param {string} [input] */
export function resolveColor(input) {
	const raw = (input ?? "").trim()
	if (!raw) return QE_DEFAULT_COLOR
	if (HEX_COLOR.test(raw)) return raw.toUpperCase()
	const hex = /** @type {Record<string, string>} */ (QE_PALETTE)[raw.toLowerCase().replace(/\s+/g, "-")]
	if (!hex) throw new Error(`unknown colour "${raw}"; use one of ${Object.keys(QE_PALETTE).join(", ")} or a #rrggbb hex`)
	return hex
}

/** A coloured window marks a QE-driven host so nobody types into it by mistake; the window border and the chrome edges all carry it. @param {string} color */
export const colorCustomizations = (color) => ({
	"window.activeBorder": color,
	"window.inactiveBorder": color,
	"titleBar.activeBackground": color,
	"titleBar.inactiveBackground": color,
	"titleBar.border": color,
	"statusBar.border": color,
	"activityBar.border": color,
})

/** Profile `User/settings.json` for a QE slot; workspace trust stays enabled and is accepted through the UI. @param {{ orchestrate?: boolean, verify?: boolean, color?: string }} o */
export function buildSettings({ orchestrate = false, verify = false, color }) {
	return {
		"salesforce.einsteinForDevelopers.advanced.debugLogging": true,
		"editor.accessibilitySupport": "on",
		"security.workspace.trust.enabled": true,
		"workbench.colorCustomizations": colorCustomizations(resolveColor(color)),
		...(orchestrate && { "salesforce.einsteinForDevelopers.orchestrate.enabled": true }),
		...(verify && { "salesforce.einsteinForDevelopers.orchestrate.verifyWithModel": true }),
	}
}

/** Paths a teardown may delete: strictly inside `root`, never `root` itself. @param {string} dir @param {string} root */
export function isUnderRoot(dir, root) {
	const rel = path.relative(path.resolve(root), path.resolve(dir))
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
}

/** A live pid is ours only while its command line still names our profile (guards pid reuse). @param {string} command @param {string} profile */
export const isOurProcess = (command, profile) => command.includes(profile)

/** Resolves the fixture's lockfile only (no node_modules), so `npm ci` has one real dependency to install and the setup gate triggers. @param {string} cwd */
export const lockOnly = (cwd) =>
	execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd, stdio: "ignore" })

/** Write the throwaway sfdx project (+ optional npm manifest with one devDependency and its lockfile, no packageManager pin) and the profile settings. @param {{ root: string, slot: string, org: string, npm?: boolean, orchestrate?: boolean, verify?: boolean, color?: string, git?: boolean, lock?: (cwd: string) => void }} o */
export function prepareSlot({
	root,
	slot,
	org,
	npm = false,
	orchestrate = false,
	verify = false,
	color,
	git = true,
	lock = lockOnly,
}) {
	const p = slotPaths(root, slot)
	/** @param {string} f @param {string | object} body */
	const write = (f, body) => {
		fs.mkdirSync(path.dirname(f), { recursive: true })
		fs.writeFileSync(f, typeof body === "string" ? body : `${JSON.stringify(body, null, 2)}\n`)
	}
	write(path.join(p.project, "sfdx-project.json"), {
		packageDirectories: [{ path: "force-app", default: true }],
		namespace: "",
		sourceApiVersion: "62.0",
	})
	fs.mkdirSync(path.join(p.project, "force-app"), { recursive: true })
	write(path.join(p.project, ".forceignore"), "**/.eslintrc.json\n")
	write(path.join(p.project, ".gitignore"), ".sf/\n.sfdx/\nnode_modules/\n")
	write(path.join(p.project, ".sf", "config.json"), { "target-org": org })
	write(path.join(p.project, "afv-qe.code-workspace"), { folders: [{ path: "." }] })
	if (npm) {
		// An empty lockfile makes `npm ci` a no-op and the setup gate never fires; one pinned devDependency makes it real.
		write(path.join(p.project, "package.json"), {
			name: "afv-qe-fixture",
			version: "0.0.0",
			private: true,
			devDependencies: { "is-number": "7.0.0" },
		})
		lock(p.project)
	}
	write(path.join(p.profile, "User", "settings.json"), buildSettings({ orchestrate, verify, color }))
	if (git) {
		execFileSync("git", ["init", "-q"], { cwd: p.project })
		execFileSync("git", ["add", "-A"], { cwd: p.project })
		execFileSync("git", ["-c", "user.name=afv-qe", "-c", "user.email=afv-qe@example.invalid", "commit", "-qm", "fixture"], {
			cwd: p.project,
		})
	}
	return p
}

/** @param {number} port */
async function waitReady(port) {
	const deadline = Date.now() + READY_TIMEOUT_MS
	while (Date.now() < deadline) {
		try {
			if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) return
		} catch {
			// not listening yet
		}
		await new Promise((r) => setTimeout(r, 1000))
	}
	throw new Error(`CDP port ${port} not ready after ${READY_TIMEOUT_MS / 1000}s`)
}

/** @param {number} pid */
function commandOf(pid) {
	try {
		return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim()
	} catch {
		return ""
	}
}

/** @typedef {{ slot: string, pid: number, port: number, profile: string, project: string }} SlotState */

/** @param {string} root @returns {SlotState[]} */
function readStates(root) {
	const dir = path.join(root, STATE_DIR)
	if (!fs.existsSync(dir)) return []
	return fs.readdirSync(dir).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")))
}

/** SIGTERM the process group, then SIGKILL after a grace period, only when the pid is still ours. @param {SlotState} s */
async function stopSlot(s) {
	if (!isOurProcess(commandOf(s.pid), s.profile)) return "already-gone"
	process.kill(-s.pid, "SIGTERM")
	const deadline = Date.now() + KILL_GRACE_MS
	while (Date.now() < deadline && commandOf(s.pid)) await new Promise((r) => setTimeout(r, 250))
	if (isOurProcess(commandOf(s.pid), s.profile)) process.kill(-s.pid, "SIGKILL")
	return "stopped"
}

/** @param {string[]} argv */
async function main(argv) {
	const [cmd, ...args] = argv
	const { flags } = parseArgs(args.filter((a) => !["--npm", "--orchestrate", "--verify"].includes(a)))
	const has = (/** @type {string} */ f) => args.includes(f)
	const root = flags.root
	if (!root) throw new Error("--root is required")
	if (cmd === "prepare") {
		return console.log(
			JSON.stringify(
				prepareSlot({
					root,
					slot: flags.slot,
					org: flags.org,
					npm: has("--npm"),
					orchestrate: has("--orchestrate"),
					verify: has("--verify"),
					color: flags.color,
				}),
			),
		)
	}
	if (cmd === "launch") {
		const p = slotPaths(root, flags.slot)
		const bin = flags.bin || defaultBin()
		const port = Number(flags.port)
		const child = spawn(bin, buildLaunchArgs({ port, profile: p.profile, extDir: flags["ext-dir"], workspace: p.workspace }), {
			detached: true,
			stdio: "ignore",
			env: cleanEnv(process.env),
		})
		child.unref()
		fs.mkdirSync(path.dirname(p.state), { recursive: true })
		fs.writeFileSync(p.state, JSON.stringify({ slot: flags.slot, pid: child.pid, port, profile: p.profile, project: p.project }))
		await waitReady(port)
		return console.log(JSON.stringify({ slot: flags.slot, pid: child.pid, port }))
	}
	if (cmd === "status") {
		return console.log(
			JSON.stringify(
				readStates(root).map((s) => ({ ...s, alive: isOurProcess(commandOf(s.pid), s.profile) })),
				null,
				2,
			),
		)
	}
	if (cmd === "teardown") {
		const keep = new Set((flags.keep || "").split(",").filter(Boolean))
		const report = []
		for (const s of readStates(root)) {
			if (keep.has(s.slot)) {
				report.push({ slot: s.slot, action: "kept", port: s.port })
				continue
			}
			const stopped = await stopSlot(s)
			const slotDir = path.dirname(s.profile)
			if (isUnderRoot(slotDir, root)) fs.rmSync(slotDir, { recursive: true, force: true })
			fs.rmSync(path.join(root, STATE_DIR, `${s.slot}.json`), { force: true })
			report.push({ slot: s.slot, action: stopped })
		}
		if (!keep.size) {
			for (const d of ["ext", "vsix"])
				if (isUnderRoot(path.join(root, d), root)) fs.rmSync(path.join(root, d), { recursive: true, force: true })
		}
		return console.log(JSON.stringify({ report, evidence: path.join(root, EVIDENCE_DIR) }, null, 2))
	}
	throw new Error("usage: hosts.mjs prepare|launch|status|teardown — see header")
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).catch((e) => {
		console.error(e instanceof Error ? e.message : String(e))
		process.exit(1)
	})
}
