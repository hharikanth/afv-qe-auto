#!/usr/bin/env node
// @ts-check
// Access preflight for afv-qe-auto: find what would block an unattended run (a deny rule, a missing tool, an unwritable run root, a busy CDP port) so nothing is asked that already works. See SKILL.md Step 0.
// Dependency-free and read-only. An allow rule is deliberately not required: the session may auto-approve, so only an explicit deny or a failed probe is a problem.
//
// Usage:
//   permissions.mjs check [--cwd DIR] [--home DIR] [--declined b,c] [--hosts N]   # {denied, probes, blocked}; exit 2 when anything is blocked
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "./cdp.mjs"
import { defaultBin } from "./hosts.mjs"

const RUN = "//private/tmp/afv-qe-auto"
const RUN_ROOT = "/private/tmp/afv-qe-auto"
const FIRST_PORT = 9333
const SCRIPTS = "node .claude/skills/afv-qe-auto/scripts"

/**
 * @typedef {object} Requirement
 * @property {string} id
 * @property {string} rule the `Tool(spec)` form a deny rule would take
 * @property {string} sample a concrete command or path the rule must cover
 * @property {string} why shown to the user when something blocks it
 * @property {string[]} [grants] optional Step 0 grants that need this rule; it is not checked when every one of them was declined
 */

/** @type {Requirement[]} */
export const REQUIREMENTS = [
	{
		id: "scripts",
		rule: `Bash(${SCRIPTS}/*)`,
		sample: `${SCRIPTS}/cdp.mjs page --port 9333`,
		why: "drives, plans and tears down the dev hosts; every step runs through these scripts",
	},
	{
		id: "vscode-cli",
		rule: "Bash(code --extensions-dir *)",
		sample: "code --extensions-dir /private/tmp/afv-qe-auto/ext --install-extension x.vsix --force",
		why: "installs the VSIX and its dependencies into the throwaway extensions dir",
	},
	{
		id: "unzip",
		rule: "Bash(unzip *)",
		sample: "unzip -p x.vsix extension/package.json",
		why: "reads the VSIX's declared extension dependencies",
	},
	{
		id: "gh-pr",
		rule: "Bash(gh pr *)",
		sample: "gh pr view 1 --json headRefOid",
		why: "reads the PR and posts the sign-off comment (auto-post, labeled automated)",
	},
	{
		id: "gh-api",
		rule: "Bash(gh api *)",
		sample: "gh api repos/o/r/actions/artifacts",
		why: "finds the head-pinned VSIX artifact",
	},
	{
		id: "gh-run",
		rule: "Bash(gh run download *)",
		sample: "gh run download 1 -n vsix-pr1 --dir /tmp/x",
		why: "downloads the VSIX artifact for the tested head",
	},
	{
		id: "sf-org",
		rule: "Bash(sf org display *)",
		sample: "sf org display --target-org a --json",
		why: "confirms each org is connected (status only, never tokens)",
	},
	{
		id: "worktree",
		rule: "Bash(git worktree *)",
		sample: "git worktree add --detach /tmp/qe-vsix-build abc",
		why: "local VSIX build fallback from a detached worktree at the tested head",
	},
	{
		id: "vsix-build",
		rule: "Bash(pnpm vsix:all*)",
		sample: "pnpm vsix:all",
		why: "local VSIX build fallback when no CI artifact matches the head",
	},
	{
		id: "provision-org",
		rule: "Bash(pnpm test:e2e:provision-afv-org *)",
		sample: "pnpm test:e2e:provision-afv-org --alias a",
		why: "provisions a scratch org (needs the scratch-org grant)",
		grants: ["b", "d"],
	},
	{
		id: "apply-perms",
		rule: "Bash(pnpm test:e2e:apply-afv-perms *)",
		sample: "pnpm test:e2e:apply-afv-perms a",
		why: "applies the AFV entitlement recipe to an org (needs the entitlement grant)",
		grants: ["c"],
	},
	{
		id: "run-write",
		rule: `Edit(${RUN}/**)`,
		sample: `${RUN}/results/a.json`,
		why: "writes plan, results and evidence under the run root",
	},
	{ id: "run-read", rule: `Read(${RUN}/**)`, sample: `${RUN}/evidence/a/shot.png`, why: "inspects the screenshots it captured" },
	{
		id: "qe-tmp",
		rule: "Edit(//tmp/qe-*)",
		sample: "//tmp/qe-body.md",
		why: "afv-qe's sign-off draft and tested-head marker files",
	},
]

/** @param {string} file @returns {unknown} */
function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"))
	} catch {
		return undefined
	}
}

/** @param {unknown} v @returns {string[]} */
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : [])

/** Deny rules merged across user and project settings; a missing or unreadable file contributes nothing. @param {string} cwd @param {string} home */
export function loadDenyRules(cwd, home) {
	const files = ["settings.json", "settings.local.json"].flatMap((n) => [
		path.join(home, ".claude", n),
		path.join(cwd, ".claude", n),
	])
	return files.flatMap((f) => {
		const raw = readJson(f)
		const perms = raw && typeof raw === "object" ? /** @type {Record<string, unknown>} */ (raw).permissions : undefined
		return perms && typeof perms === "object" ? strings(/** @type {Record<string, unknown>} */ (perms).deny) : []
	})
}

/** @param {string} rule @returns {{ tool: string, spec?: string }} */
export function parseRule(rule) {
	const m = /^([A-Za-z_]+)\((.*)\)$/s.exec(rule)
	return m ? { tool: m[1], spec: m[2] } : { tool: rule }
}

/** Command specs use `*` as any run; the legacy `prefix:*` means the same as `prefix *`. Path specs stop `*` at a slash and let `**` cross it. @param {string} spec @param {boolean} isPath */
function specToRegex(spec, isPath) {
	const body = spec.replace(/:\*$/, " *")
	const parts = body.split(/(\*\*|\*)/).map((t) => {
		if (t === "**") return ".*"
		if (t === "*") return isPath ? "[^/]*" : ".*"
		return t.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
	})
	return new RegExp(`^${parts.join("")}$`, "s")
}

/** Edit and Write rules cover each other's tool; a bare tool name covers every use. @param {string} rule @param {string} tool @param {string} sample */
export function covers(rule, tool, sample) {
	const r = parseRule(rule)
	const same = r.tool === tool || (tool === "Edit" && r.tool === "Write")
	if (!same) return false
	if (r.spec === undefined) return true
	return specToRegex(r.spec, tool !== "Bash").test(sample)
}

/** @param {string[]} denyRules @param {{ declined?: string[] }} [o] optional grants the user declined */
export function deniedRequirements(denyRules, { declined = [] } = {}) {
	return REQUIREMENTS.filter((r) => !r.grants || r.grants.some((g) => !declined.includes(g)))
		.filter((r) => denyRules.some((d) => covers(d, parseRule(r.rule).tool, r.sample)))
		.map((r) => ({ id: r.id, rule: r.rule, why: r.why }))
}

/** @param {string} name @param {string} [pathEnv] */
export function onPath(name, pathEnv = process.env.PATH ?? "") {
	return pathEnv.split(path.delimiter).some((dir) => {
		try {
			fs.accessSync(path.join(dir, name), fs.constants.X_OK)
			return true
		} catch {
			return false
		}
	})
}

/** The run root must be creatable and writable before any host launches. @param {string} root */
export function runRootWritable(root) {
	const probe = path.join(root, `.probe-${process.pid}`)
	try {
		fs.mkdirSync(root, { recursive: true })
		fs.writeFileSync(probe, "")
		fs.rmSync(probe, { force: true })
		return true
	} catch {
		return false
	}
}

/** @param {number} port */
export const portFree = (port) =>
	new Promise((resolve) => {
		const srv = net.createServer()
		srv.once("error", () => resolve(false))
		srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)))
	})

/** @param {string} cmd @param {string[]} args */
function succeeds(cmd, args) {
	try {
		execFileSync(cmd, args, { stdio: "ignore" })
		return true
	} catch {
		return false
	}
}

/** @typedef {{ id: string, ok: boolean, detail: string }} Probe */

/** Machine facts the unattended run depends on; CDP needs no OS accessibility or screen-recording grant, so none is probed. @param {{ hosts?: number, root?: string }} [o] @returns {Promise<Probe[]>} */
export async function machineProbes({ hosts = 4, root = RUN_ROOT } = {}) {
	/** @type {Probe[]} */
	const tools = ["git", "gh", "sf", "unzip", "pnpm"].map((t) => ({
		id: t,
		ok: onPath(t),
		detail: onPath(t) ? "on PATH" : "not on PATH",
	}))
	const app = fs.existsSync(defaultBin())
	const ports = await Promise.all(
		Array.from({ length: hosts }, (_, i) => portFree(FIRST_PORT + i).then((ok) => ({ port: FIRST_PORT + i, ok }))),
	)
	return [
		...tools,
		{ id: "gh-auth", ok: onPath("gh") && succeeds("gh", ["auth", "status"]), detail: "gh logged in" },
		{ id: "vscode", ok: app || onPath("code"), detail: app ? defaultBin() : "VS Code not found; pass --bin to hosts.mjs launch" },
		{ id: "run-root", ok: runRootWritable(root), detail: root },
		...ports.map((p) => ({
			id: `port-${p.port}`,
			ok: p.ok,
			detail: p.ok ? "free" : "in use: a stale host or another process holds it",
		})),
	]
}

/** @param {string[]} argv */
async function main(argv) {
	const [cmd, ...args] = argv
	const { flags } = parseArgs(args)
	if (cmd !== "check") throw new Error("usage: permissions.mjs check — see header")
	const declined = (flags.declined || "").split(",").filter(Boolean)
	const denied = deniedRequirements(loadDenyRules(flags.cwd || process.cwd(), flags.home || os.homedir()), { declined })
	const probes = await machineProbes({ hosts: flags.hosts ? Number(flags.hosts) : undefined })
	const blocked = [...denied.map((d) => d.id), ...probes.filter((p) => !p.ok).map((p) => p.id)]
	console.log(JSON.stringify({ denied, probes, blocked }, null, 2))
	if (blocked.length) process.exit(2)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).catch((e) => {
		console.error(e instanceof Error ? e.message : String(e))
		process.exit(1)
	})
}
