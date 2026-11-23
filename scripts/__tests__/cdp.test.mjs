// @ts-check
// Unit tests for cdp.mjs: pure target selection, expression wrapping, arg parsing and log slicing (no live browser).
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { EXT } from "../../../afv-qe/scripts/qe-env.mjs"
import {
	countLines,
	findAfvLog,
	hostErrorReport,
	hostErrors,
	linesSince,
	parseArgs,
	pickPage,
	pickWebview,
	wrapPageExpr,
	wrapWebviewExpr,
} from "../cdp.mjs"

/** @type {string[]} */
const tmp = []
const mkTmp = () => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-"))
	tmp.push(d)
	return d
}
afterEach(() => {
	for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** @param {string} type @param {string} url */
const target = (type, url) => ({ id: url, type, title: "", url, webSocketDebuggerUrl: `ws://x/${url}` })

describe("target selection", () => {
	it("picks the workbench page and ignores devtools", () => {
		const t = [target("page", "devtools://a"), target("page", "vscode-file://x/workbench.html")]
		expect(pickPage(t)?.url).toContain("workbench")
	})
	it("indexes AFV webviews by index.html iframes only", () => {
		const t = [
			target("iframe", "https://x/other.html"),
			target("iframe", "https://x/index.html?a"),
			target("iframe", "https://x/index.html?b"),
		]
		expect(pickWebview(t, 0)?.url).toContain("?a")
		expect(pickWebview(t, 1)?.url).toContain("?b")
		expect(pickWebview(t, 2)).toBeUndefined()
	})
})

describe("expression wrappers", () => {
	it("binds the inner iframe document as d and fails loudly when it is absent", () => {
		const e = wrapWebviewExpr("return d.title")
		expect(e).toContain("iframe#active-frame")
		expect(e).toContain("no iframe#active-frame")
		expect(e).toContain("return d.title")
	})
	it("wraps page bodies async so await works", () => {
		expect(wrapPageExpr("return 1")).toMatch(/^\(async \(\) =>/)
	})
})

describe("parseArgs", () => {
	it("separates flags from positionals", () => {
		expect(parseArgs(["--port", "9333", "return 1", "--wv", "1"])).toEqual({
			flags: { port: "9333", wv: "1" },
			rest: ["return 1"],
		})
	})
})

describe("afv.log helpers", () => {
	/** @param {string} profile @param {string} session @param {string} body */
	const writeLog = (profile, session, body) => {
		const dir = path.join(profile, "logs", session, "window1", "exthost", EXT)
		fs.mkdirSync(dir, { recursive: true })
		const f = path.join(dir, "afv.log")
		fs.writeFileSync(f, body)
		return f
	}

	it("finds the newest afv.log under the profile, ignoring other extensions", () => {
		const p = mkTmp()
		const old = writeLog(p, "20260101T000000", "a\n")
		fs.utimesSync(old, new Date(1000), new Date(1000))
		const fresh = writeLog(p, "20260102T000000", "b\n")
		const other = path.join(p, "logs", "s", "window1", "exthost", "other.ext")
		fs.mkdirSync(other, { recursive: true })
		fs.writeFileSync(path.join(other, "afv.log"), "x\n")
		expect(findAfvLog(p)).toBe(fresh)
	})

	it("returns empty when no log exists yet", () => {
		expect(findAfvLog(mkTmp())).toBe("")
	})

	it("slices lines after a mark, handles CRLF, and filters by regex", () => {
		const f = path.join(mkTmp(), "afv.log")
		fs.writeFileSync(f, "evt=a\r\nevt=b lvl=ERROR\r\nevt=c\r\n")
		expect(countLines(f)).toBe(3)
		expect(linesSince(f, 1)).toEqual(["evt=b lvl=ERROR", "evt=c"])
		expect(linesSince(f, 0, "ERROR")).toEqual(["evt=b lvl=ERROR"])
	})
})

describe("hostErrors", () => {
	it("collects [error] lines from the renderer and exthost logs only", () => {
		const profile = mkTmp()
		const dir = path.join(profile, "logs", "20260101T000000", "window1")
		fs.mkdirSync(dir, { recursive: true })
		fs.writeFileSync(path.join(dir, "renderer.log"), "ok\n2026 [error] boom\n")
		fs.writeFileSync(path.join(dir, "exthost.log"), "[info] fine\n")
		fs.writeFileSync(path.join(dir, "other.log"), "[error] ignored\n")
		expect(hostErrors(profile)).toEqual(["renderer.log: 2026 [error] boom"])
	})
	it("returns nothing when the profile has no logs yet", () => {
		expect(hostErrors(mkTmp())).toEqual([])
	})
	it("counts node warnings and third-party MCP connect failures as noise, not failures", () => {
		const profile = mkTmp()
		const dir = path.join(profile, "logs", "20260101T000000", "window1")
		fs.mkdirSync(dir, { recursive: true })
		fs.writeFileSync(
			path.join(dir, "renderer.log"),
			[
				"t [error] [Extension Host] (node:1) [DEP0169] DeprecationWarning: url.parse",
				"t [error] [Extension Host] (node:1) MaxListenersExceededWarning: leak",
				't [error] [Extension Host] MCPClient errored: {"code":"MCP_CLIENT_CONNECT_FAILED","category":"THIRD_PARTY"}',
				"t [error] [Extension Host] activation failed: TypeError",
			].join("\n"),
		)
		const r = hostErrorReport(profile)
		expect(r.fatal).toEqual(["renderer.log: t [error] [Extension Host] activation failed: TypeError"])
		expect(r.benign).toEqual({ "node-warning": 2, "third-party-mcp": 1 })
	})
	it("treats other extensions' shutdown noise as noise but keeps an AFV error fatal", () => {
		const profile = mkTmp()
		const dir = path.join(profile, "logs", "20260101T000000", "window1")
		fs.mkdirSync(dir, { recursive: true })
		fs.writeFileSync(
			path.join(dir, "renderer.log"),
			[
				"t [error] AsyncFiberException at salesforce.salesforcedx-vscode-org-68.12.0/closeExtensionScope",
				"t [error] ProxyResolver#resolveProxy Canceled",
				"t [error] PendingMigrationError: navigator is now a global in nodejs",
				"t [error] [Extension Host] Canceled",
				"t [error] [Extension Host] salesforcedx-einstein-gpt dist/extension.js: TypeError",
			].join("\n"),
		)
		const r = hostErrorReport(profile)
		expect(r.benign).toEqual({ "other-extension": 4 })
		expect(r.fatal).toHaveLength(1)
	})
	it("clips a very long failure line", () => {
		const profile = mkTmp()
		const dir = path.join(profile, "logs", "20260101T000000", "window1")
		fs.mkdirSync(dir, { recursive: true })
		fs.writeFileSync(path.join(dir, "exthost.log"), `[error] ${"x".repeat(2000)}`)
		expect(hostErrors(profile)[0].length).toBeLessThan(300)
	})
})
