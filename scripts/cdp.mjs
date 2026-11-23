#!/usr/bin/env node
// @ts-check
// CDP driver for an isolated VS Code host: evaluate JS in the workbench or an AFV webview, type, press keys, screenshot, read afv.log. See SKILL.md.
// Dependency-free (Node 24 built-in WebSocket + fetch); loopback only, never OS-level input.
//
// Usage (every command needs --port):
//   cdp.mjs targets --port P
//   cdp.mjs page --port P '<js body that returns>'
//   cdp.mjs act --port P [--wv N] [--shot f.png] '<js body that returns; `d` = webview inner document>'
//   cdp.mjs type --port P [--wv N] "text"
//   cdp.mjs key --port P Enter|Escape|Tab|ArrowDown|ArrowUp|F1   # F1 opens the command palette
//   cdp.mjs wtype --port P "text"                                  # insert text into the focused workbench input (palette, quick pick)
//   cdp.mjs shot --port P file.png
//   cdp.mjs log-mark --profile DIR            # {file, lines} of the newest afv.log
//   cdp.mjs log-since --file F --from N [--grep RE]
//   cdp.mjs host-errors --profile DIR         # [error] lines in the window's renderer/exthost logs: the unattended "console clean" + activation gate
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { EXT } from "../../afv-qe/scripts/qe-env.mjs"

export const HOST = "127.0.0.1"
const CALL_TIMEOUT_MS = 30_000

/** Lowercased key name → CDP key descriptor; only the keys quick picks and menus need. */
export const KEYS = {
	enter: { key: "Enter", code: "Enter", vk: 13 },
	escape: { key: "Escape", code: "Escape", vk: 27 },
	tab: { key: "Tab", code: "Tab", vk: 9 },
	arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
	arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
	f1: { key: "F1", code: "F1", vk: 112 },
}

/** Split `--flag value` pairs from positionals. @param {string[]} argv */
export function parseArgs(argv) {
	/** @type {Record<string, string>} */
	const flags = {}
	/** @type {string[]} */
	const rest = []
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]
		if (a.startsWith("--") && i + 1 < argv.length) flags[a.slice(2)] = argv[++i]
		else rest.push(a)
	}
	return { flags, rest }
}

/** @typedef {{ id: string, type: string, title: string, url: string, webSocketDebuggerUrl: string }} Target */

/** The workbench window: the `page` target that is not DevTools. @param {Target[]} targets */
export function pickPage(targets) {
	const pages = targets.filter((t) => t.type === "page" && !t.url.startsWith("devtools:"))
	return pages.find((t) => t.url.includes("workbench")) || pages[0]
}

/** Nth AFV webview (0 = sidebar, 1 = Task Board when open). @param {Target[]} targets @param {number} [index] */
export function pickWebview(targets, index = 0) {
	return targets.filter((t) => t.type === "iframe" && t.url.includes("index.html"))[index]
}

/** Run `body` async with `d` bound to the webview's inner same-origin document; `body` must `return`. @param {string} body */
export function wrapWebviewExpr(body) {
	return `(async () => { const d = document.querySelector('iframe#active-frame')?.contentDocument; if (!d) throw new Error('no iframe#active-frame in this webview'); ${body}\n})()`
}

/** Run `body` async in the workbench; `body` must `return`. @param {string} body */
export function wrapPageExpr(body) {
	return `(async () => { ${body}\n})()`
}

/** @param {number} port @param {typeof fetch} [fetchImpl] @returns {Promise<Target[]>} */
export async function listTargets(port, fetchImpl = fetch) {
	const res = await fetchImpl(`http://${HOST}:${port}/json/list`)
	return res.json()
}

/** One CDP session over a target's debugger socket. @param {string} wsUrl */
export function connect(wsUrl) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(wsUrl)
		let next = 0
		/** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void }>} */
		const pending = new Map()
		ws.onmessage = (ev) => {
			const msg = JSON.parse(String(ev.data))
			const p = pending.get(msg.id)
			if (!p) return
			pending.delete(msg.id)
			if (msg.error) p.reject(new Error(msg.error.message))
			else p.resolve(msg.result)
		}
		ws.onerror = () => reject(new Error(`cannot open ${wsUrl}`))
		ws.onopen = () =>
			resolve({
				/** @param {string} method @param {object} [params] */
				send: (method, params = {}) =>
					new Promise((res, rej) => {
						const id = ++next
						const timer = setTimeout(() => rej(new Error(`${method} timed out`)), CALL_TIMEOUT_MS)
						pending.set(id, {
							resolve: (v) => {
								clearTimeout(timer)
								res(v)
							},
							reject: (e) => {
								clearTimeout(timer)
								rej(e)
							},
						})
						ws.send(JSON.stringify({ id, method, params }))
					}),
				close: () => ws.close(),
			})
	})
}

/** Evaluate and unwrap; a thrown page error becomes a thrown Error with the page's message. @param {(m: string, p?: object) => Promise<any>} send @param {string} expression */
export async function evaluate(send, expression) {
	const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
	if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
	return r.result.value
}

/** Depth-limited walk of `<profile>/logs`; a directory VS Code rotates mid-scan is skipped, not fatal. @param {string} profile @param {(file: string) => void} visit */
function walkLogs(profile, visit) {
	/** @param {string} d @param {number} depth */
	const walk = (d, depth) => {
		if (depth > 6) return
		let entries
		try {
			entries = fs.readdirSync(d, { withFileTypes: true })
		} catch {
			return
		}
		for (const e of entries) {
			const f = path.join(d, e.name)
			if (e.isDirectory()) walk(f, depth + 1)
			else visit(f)
		}
	}
	walk(path.join(profile, "logs"), 0)
}

/** Newest afv.log under `<profile>/logs` (each window and reload gets its own dir). @param {string} profile */
export function findAfvLog(profile) {
	let best = { file: "", mtimeMs: -1 }
	walkLogs(profile, (f) => {
		if (path.basename(f) !== "afv.log" || path.basename(path.dirname(f)) !== EXT) return
		try {
			const m = fs.statSync(f).mtimeMs
			if (m > best.mtimeMs) best = { file: f, mtimeMs: m }
		} catch {
			// VS Code can rotate a log between readdir and stat — skip it.
		}
	})
	return best.file
}

/** Environmental noise a healthy host always logs; counted, never a failure. */
const BENIGN = [
	["node-warning", /\(node:\d+\) (?:\[\w+\] )?(?:DeprecationWarning|MaxListenersExceededWarning|ExperimentalWarning)/],
	[
		"other-extension",
		/salesforcedx-vscode-(?!einstein)|AsyncFiberException|PendingMigrationError|ProxyResolver#resolveProxy|\] Canceled/,
	],
	["third-party-mcp", /"category":"THIRD_PARTY"|MCP_CLIENT_(?:CONNECT|GET_TOOLSETS)_FAILED|Failed to list toolsets/],
]
const MAX_LINE = 240

/** Splits a host's [error] lines into real failures and known environmental noise; long lines are clipped so one stack cannot flood a report. @param {string} profile */
export function hostErrorReport(profile) {
	/** @type {string[]} */
	const fatal = []
	/** @type {Record<string, number>} */
	const benign = {}
	walkLogs(profile, (f) => {
		const name = path.basename(f)
		if (name !== "renderer.log" && name !== "exthost.log") return
		try {
			for (const line of fs.readFileSync(f, "utf8").split(/\r?\n/)) {
				if (!/\[error\]/.test(line)) continue
				const kind = BENIGN.find(([, re]) => re.test(line))?.[0]
				if (kind) benign[kind] = (benign[kind] ?? 0) + 1
				else fatal.push(`${name}: ${line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line}`)
			}
		} catch {
			// A log rotated mid-scan is skipped, not fatal.
		}
	})
	return { fatal, benign }
}

/** The unattended "console clean" signal: only non-environmental [error] lines. @param {string} profile */
export const hostErrors = (profile) => hostErrorReport(profile).fatal

/** Lines of `file` after the first `from`, optionally filtered by regex. @param {string} file @param {number} from @param {string} [grep] */
export function linesSince(file, from, grep) {
	const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).slice(from)
	if (!grep) return lines
	const re = new RegExp(grep)
	return lines.filter((l) => re.test(l))
}

/** @param {string} file */
export const countLines = (file) => fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).length

/** @param {number} port */
async function workbench(port) {
	const t = pickPage(await listTargets(port))
	if (!t) throw new Error(`no workbench page on port ${port}`)
	return connect(t.webSocketDebuggerUrl)
}

/** @param {number} port @param {number} wv */
async function webview(port, wv) {
	const t = pickWebview(await listTargets(port), wv)
	if (!t) throw new Error(`no AFV webview #${wv} on port ${port} (is the view open?)`)
	return connect(t.webSocketDebuggerUrl)
}

/** @param {{ send: (m: string, p?: object) => Promise<any> }} s @param {string} file */
async function screenshot(s, file) {
	const r = await s.send("Page.captureScreenshot", { format: "png" })
	fs.writeFileSync(file, Buffer.from(r.data, "base64"))
}

const out = (/** @type {unknown} */ v) => console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2))

/** @param {{ send: (m: string, p?: object) => Promise<any> }} s @param {string} name */
async function pressKey(s, name) {
	const k = KEYS[/** @type {keyof typeof KEYS} */ (name.toLowerCase())]
	if (!k)
		throw new Error(
			`unknown key ${name}; use ${Object.values(KEYS)
				.map((v) => v.key)
				.join("|")}`,
		)
	for (const type of ["keyDown", "keyUp"]) {
		await s.send("Input.dispatchKeyEvent", { type, key: k.key, code: k.code, windowsVirtualKeyCode: k.vk })
	}
}

/** Workbench-targeted commands: page eval, screenshot, key press, text into the focused input. @param {number} port @param {string} cmd @param {string} arg */
async function runWorkbench(port, cmd, arg) {
	const s = await workbench(port)
	try {
		if (cmd === "page") return out(await evaluate(s.send, wrapPageExpr(arg)))
		if (cmd === "shot") return await screenshot(s, arg)
		if (cmd === "wtype") return void (await s.send("Input.insertText", { text: arg }))
		return await pressKey(s, arg)
	} finally {
		s.close()
	}
}

/** Webview-targeted commands: eval in the inner document (optional workbench screenshot), or type into the composer. @param {number} port @param {number} wv @param {string} cmd @param {{ arg: string, shot?: string }} o */
async function runWebview(port, wv, cmd, { arg, shot }) {
	const s = await webview(port, wv)
	try {
		if (cmd === "act") {
			const value = await evaluate(s.send, wrapWebviewExpr(arg))
			if (shot) await runWorkbench(port, "shot", shot)
			return out(value)
		}
		const focused = await evaluate(s.send, wrapWebviewExpr(FOCUS_COMPOSER))
		if (!focused) throw new Error("no visible contenteditable composer")
		await s.send("Input.insertText", { text: arg })
	} finally {
		s.close()
	}
}

const FOCUS_COMPOSER =
	"const el = [...d.querySelectorAll('[contenteditable]')].find((e) => e.getBoundingClientRect().width > 0); if (!el) return false; el.focus(); return true"
const WORKBENCH_CMDS = new Set(["page", "shot", "key", "wtype"])
const WEBVIEW_CMDS = new Set(["act", "type"])

/** @param {string[]} argv */
async function main(argv) {
	const [cmd, ...args] = argv
	const { flags, rest } = parseArgs(args)
	const port = Number(flags.port)
	if (cmd === "log-mark") {
		const file = findAfvLog(flags.profile)
		return out({ file, lines: file ? countLines(file) : 0 })
	}
	if (cmd === "host-errors") {
		const { fatal, benign } = hostErrorReport(flags.profile)
		const noise = Object.entries(benign)
			.map(([k, n]) => `${n} ${k}`)
			.join(", ")
		if (noise) console.error(`# environmental, not failures: ${noise}`)
		return out(fatal.join("\n"))
	}
	if (cmd === "log-since") return out(linesSince(flags.file, Number(flags.from || 0), flags.grep).join("\n"))
	if (!port) throw new Error("--port is required")
	if (cmd === "targets") return out((await listTargets(port)).map(({ id, type, title, url }) => ({ id, type, title, url })))
	if (WORKBENCH_CMDS.has(cmd)) return runWorkbench(port, cmd, rest[0])
	if (WEBVIEW_CMDS.has(cmd)) return runWebview(port, Number(flags.wv || 0), cmd, { arg: rest[0], shot: flags.shot })
	throw new Error("usage: cdp.mjs targets|page|act|type|key|wtype|shot|log-mark|log-since|host-errors — see header")
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).catch((e) => {
		console.error(e instanceof Error ? e.message : String(e))
		process.exit(1)
	})
}
