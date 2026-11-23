// @ts-check
// Unit tests for pr-state.mjs: flag a PR that does not need a fresh QE run before any work starts.
import { describe, expect, it } from "vitest"
import { assess, parseMarker } from "../pr-state.mjs"

const HEAD = "52c6a9adf49725e391a17349e7af5bf3add5596d"
const marker = (/** @type {string} */ sha, verdict = "pass") =>
	`<!-- afv-qe:signoff sha=${sha} verdict=${verdict} -->\n## QE sign-off`

describe("parseMarker", () => {
	it("reads sha and verdict from the first line, with or without a product sha", () => {
		expect(parseMarker(marker(HEAD, "warn"))).toEqual({ sha: HEAD, verdict: "warn" })
		expect(parseMarker(`<!-- afv-qe:signoff sha=${HEAD} product=${HEAD} verdict=block -->`)).toEqual({
			sha: HEAD,
			verdict: "block",
		})
	})

	it("ignores a marker that is not the first line, or a malformed verdict", () => {
		expect(parseMarker(`intro\n${marker(HEAD)}`)).toBeUndefined()
		expect(parseMarker(marker(HEAD, "great"))).toBeUndefined()
		expect(parseMarker("")).toBeUndefined()
	})
})

describe("assess", () => {
	it("is ok for an open, non-draft PR with no sign-off", () => {
		expect(assess({ state: "OPEN", isDraft: false, headRefOid: HEAD, comments: [{ body: "lgtm" }] })).toEqual({
			ok: true,
			head: HEAD,
			findings: [],
		})
	})

	it("flags a merged PR and a closed one", () => {
		expect(assess({ state: "MERGED", headRefOid: HEAD }).findings.map((f) => f.kind)).toEqual(["merged"])
		expect(assess({ state: "CLOSED", headRefOid: HEAD }).findings.map((f) => f.kind)).toEqual(["closed"])
	})

	it("flags a draft only while the PR is open", () => {
		expect(assess({ state: "OPEN", isDraft: true, headRefOid: HEAD }).findings.map((f) => f.kind)).toEqual(["draft"])
		expect(assess({ state: "MERGED", isDraft: true, headRefOid: HEAD }).findings.map((f) => f.kind)).toEqual(["merged"])
	})

	it("flags a sign-off for the current head, including a short sha, and reports it alongside merged", () => {
		const r = assess({ state: "MERGED", headRefOid: HEAD, comments: [{ body: marker(HEAD.slice(0, 7), "pass") }] })
		expect(r.ok).toBe(false)
		expect(r.findings.map((f) => f.kind)).toEqual(["merged", "signed-off"])
	})

	it("does not count a sign-off for an older head", () => {
		const old = "a".repeat(40)
		expect(assess({ state: "OPEN", headRefOid: HEAD, comments: [{ body: marker(old) }] }).ok).toBe(true)
	})

	it("tolerates comments with no body", () => {
		expect(assess({ state: "OPEN", headRefOid: HEAD, comments: [{}] }).ok).toBe(true)
	})
})
