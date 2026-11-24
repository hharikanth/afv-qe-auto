#!/usr/bin/env node
// @ts-check
// Builds the VSIX under test locally, for this host's platform, from a detached worktree pinned to the exact tested head. See SKILL.md Step D.
// Dependency-free. Never downloads a CI artifact: a downloaded VSIX can lag the head or target another platform, a local build cannot.
//
// Usage:
//   build-vsix.mjs build   --sha FULL_SHA --root R [--repo DIR] [--ref REF]   # -> {R}/vsix/<vsix> + PROVENANCE.json; prints that JSON
//   build-vsix.mjs cleanup --root R [--repo DIR]                              # removes the build worktree
import { execFileSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "./cdp.mjs"

const FULL_SHA = /^[0-9a-f]{40}$/
const BUILD_DIR = "build"
/** Platforms the extension ships a VSIX for, keyed `<process.platform>-<process.arch>`; the value is vsce's `--target`. */
const TARGETS = new Map([
	["darwin-arm64", "darwin-arm64"],
	["darwin-x64", "darwin-x64"],
	["linux-arm64", "linux-arm64"],
	["linux-x64", "linux-x64"],
	["win32-x64", "win32-x64"],
])

/** The vsce target for this host; throws on a platform the extension does not ship. @param {string} [platform] @param {string} [arch] */
export function hostTarget(platform = process.platform, arch = process.arch) {
	const target = TARGETS.get(`${platform}-${arch}`)
	if (!target) throw new Error(`no VSIX target for ${platform}-${arch}; supported: ${[...TARGETS.keys()].join(", ")}`)
	return target
}

/** Exactly one VSIX for the host target, else throw: two would let a stale file win. @param {string[]} files @param {string} target */
export function pickVsix(files, target) {
	const re = new RegExp(`^salesforcedx-einstein-gpt-${target}-\\d+\\.\\d+\\.\\d+[^/]*\\.vsix$`)
	const hits = files.filter((f) => re.test(path.basename(f)))
	if (hits.length !== 1)
		throw new Error(`expected exactly one ${target} VSIX, found ${hits.length}: ${hits.join(", ") || "none"}`)
	return hits[0]
}

/** Both SHAs must be full and equal; a branch name or a short SHA would build whatever the ref points at today. @param {string} wanted @param {string} actual */
export function assertHead(wanted, actual) {
	if (!FULL_SHA.test(wanted)) throw new Error("--sha must be a full 40-hex commit")
	if (wanted !== actual.trim()) throw new Error(`worktree is at ${actual.trim()}, not the tested head ${wanted}`)
}

/** @param {string} cmd @param {string[]} args @param {string} cwd */
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm"

/** @param {string} file */
const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")

/** @param {{ sha: string, root: string, repo: string, ref?: string }} o */
export function build({ sha, root, repo, ref }) {
	if (!FULL_SHA.test(sha)) throw new Error("--sha must be a full 40-hex commit")
	const target = hostTarget()
	const checkout = path.join(root, BUILD_DIR, "checkout")
	if (fs.existsSync(checkout)) throw new Error(`${checkout} already exists; run cleanup first`)
	fs.mkdirSync(path.dirname(checkout), { recursive: true })
	// A PR head is not on any branch, so fetch it by SHA (or the PR ref for a fork) before the worktree needs it.
	run("git", ["fetch", "origin", ref ?? sha], repo)
	run("git", ["worktree", "add", "--detach", checkout, sha], repo)
	assertHead(sha, run("git", ["rev-parse", "HEAD"], checkout))
	run(pnpm, ["install", "--frozen-lockfile"], checkout)
	run(pnpm, ["vsix"], checkout)
	assertHead(sha, run("git", ["rev-parse", "HEAD"], checkout))
	const vsixDir = path.join(checkout, "packages", "extension", "vsix")
	const built = pickVsix(
		fs.readdirSync(vsixDir).map((f) => path.join(vsixDir, f)),
		target,
	)
	const outDir = path.join(root, "vsix")
	fs.mkdirSync(outDir, { recursive: true })
	const file = path.join(outDir, path.basename(built))
	fs.copyFileSync(built, file)
	const provenance = {
		sha,
		target,
		file,
		sha256: sha256(file),
		builtFrom: "local detached worktree",
		builtAt: new Date().toISOString(),
	}
	fs.writeFileSync(path.join(outDir, "PROVENANCE.json"), `${JSON.stringify(provenance, null, 2)}\n`)
	return provenance
}

/** @param {{ root: string, repo: string }} o */
export function cleanup({ root, repo }) {
	const checkout = path.join(root, BUILD_DIR, "checkout")
	if (fs.existsSync(checkout)) run("git", ["worktree", "remove", "--force", checkout], repo)
	run("git", ["worktree", "prune"], repo)
	fs.rmSync(path.join(root, BUILD_DIR), { recursive: true, force: true })
}

/** @param {string[]} argv */
function main(argv) {
	const [cmd, ...rest] = argv
	const { flags } = parseArgs(rest)
	if (!flags.root) throw new Error("--root is required")
	const repo = flags.repo ?? process.cwd()
	if (cmd === "build") console.log(JSON.stringify(build({ sha: flags.sha, root: flags.root, repo, ref: flags.ref }), null, 2))
	else if (cmd === "cleanup") cleanup({ root: flags.root, repo })
	else throw new Error("usage: build-vsix.mjs build|cleanup --root R [--sha S] [--repo DIR] [--ref REF]")
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		main(process.argv.slice(2))
	} catch (e) {
		console.error(e instanceof Error ? e.message : String(e))
		process.exit(1)
	}
}
