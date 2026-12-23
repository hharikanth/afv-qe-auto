QE manual validation — PR (item 1234) "fix: keep the gate open"
VSIX built from head abcdef1  ·  Ideal env: any  ·  Time: ~12 min

Risky surfaces tested:
- [PASS] Settings gate — inert-key turn succeeds on the PR build — evidence: evt=turn.completed · trace.md#turn-3
- [PASS] Rate-limit banner — banner renders and dismisses — evidence: screenshot banner.png (agent-inspected)
- [PASS] Export Conversation — file saved — evidence: evt=export.saved

Activation: [PASS]   Console clean: [PASS]
Logs: 0 WARN/ERROR · teardown-failure: none · turns: 3/3 · full
Before→after: turn failed -> succeeds; WARN 3 -> 0
Baseline skipped?: none — both applicable baselines run
Linked WI: W-12345678 — symptom absent in after-log ✅
Regression-guard: add unit for gate fallback

Verdict: ✅ OK to approve

Coverage — Model(s): claude-x → claude, gpt-y → mastra  ·  Org(s): scratch/sdb · entitled  ·  Runtime: salesforce
Environment — VSIX 4.43.1 (darwin-arm64) sha256 abcdef123456  ·  code 1.100  ·  macOS 15.1 arm64
