// @ts-check
// Unit tests for build-vsix.mjs: the host target, the single-VSIX pick, and the head-pin guard (the build itself shells out to git/pnpm).
import { describe, expect, it } from "vitest"
import { assertHead, hostTarget, pickVsix } from "../build-vsix.mjs"

const SHA = "a".repeat(40)

describe("hostTarget", () => {
	it("maps each shipped platform to its vsce target", () => {
		expect(hostTarget("darwin", "arm64")).toBe("darwin-arm64")
		expect(hostTarget("linux", "x64")).toBe("linux-x64")
		expect(hostTarget("win32", "x64")).toBe("win32-x64")
	})
	it("throws on a platform the extension does not ship", () => {
		expect(() => hostTarget("win32", "arm64")).toThrow(/no VSIX target for win32-arm64/)
	})
})

describe("pickVsix", () => {
	const f = (/** @type {string} */ t) => `/w/vsix/salesforcedx-einstein-gpt-${t}-4.43.1.vsix`
	it("returns the one VSIX built for the host target", () => {
		expect(pickVsix([f("linux-x64"), f("darwin-arm64")], "darwin-arm64")).toBe(f("darwin-arm64"))
	})
	it("throws on none or on several, so a stale file cannot win", () => {
		expect(() => pickVsix([f("linux-x64")], "darwin-arm64")).toThrow(/found 0/)
		expect(() => pickVsix([f("darwin-arm64"), "/o/salesforcedx-einstein-gpt-darwin-arm64-4.42.0.vsix"], "darwin-arm64")).toThrow(
			/found 2/,
		)
	})
})

describe("assertHead", () => {
	it("accepts the pinned head, tolerating git's trailing newline", () => {
		expect(() => assertHead(SHA, `${SHA}\n`)).not.toThrow()
	})
	it("rejects a short SHA and a worktree on another commit", () => {
		expect(() => assertHead("abc", "abc")).toThrow(/40-hex/)
		expect(() => assertHead(SHA, "b".repeat(40))).toThrow(/not the tested head/)
	})
})
