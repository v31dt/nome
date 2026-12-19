## 1. Prove native Pi resume

- [x] 1.1 Extend test/scribe-isolation.mjs with two separate Pi processes, a stable working directory and a fixture provider. Prove the second request sees a unique detail from the first and returns its own result.
- [ ] 1.2 Verify first-write interruption, exact file reopening, automatic compaction, credential isolation and fresh shell state.
- [ ] 1.3 Record the baseline cost, tokens and command count for the same correction using fresh sessions.

## 2. Carry context across corrections

- [x] 2.1 Pass handoff identity, approval and candidate revision through src/workflow.ts, Alexandria extensions/nome.ts and the Pi bridge.
- [x] 2.2 Implement private session storage, single-writer ownership, current-attempt parsing and scoped retry prompts in integrations/pi/scribe.mjs.
- [ ] 2.3 Persist the session boundary and handoff note after candidate saves. Test check failures, reviewer feedback, separate projects, revised approval and older handoffs.

## 3. Preserve interrupted work

- [x] 3.1 Share candidate validation in src/workflow.ts and src/repository.ts. Capture a private partial checkpoint after worker cleanup and before checkout disposal.
- [x] 3.2 Restore matching edits on resume. Test added, modified, deleted, ignored and protected files, stale checkpoints and incomplete tool calls.
- [ ] 3.3 Test Stop during setup, editing, verification and review, including cleanup, duplicate resume, service restart and unchanged correction count.
- [ ] 3.4 Show session recovery, saved partial work and fallback status in Pi Web. Exercise Stop and Resume through the browser.

## 4. Validate and release

- [ ] 4.1 Test transcript corruption, mismatched source, provider change, interrupted manifest publication, cancellation and retention cleanup.
- [ ] 4.2 Compare resumed and fresh runs including compaction cost. Document the measured tradeoff.
- [ ] 4.3 Run Nome, Alexandria and real Podman suites. Stage while idle, retain rollback files and verify on the next approved handoff.

## Verification

- Nome type checking and workflow tests passed. The Stop test checkpointed source, left the task unchecked and restored the source on resume.
- Pi 1.10.0 and rootless Podman tests on the VPS showed that a separate Pi process received the earlier conversation while using a fresh worker container.
- Local tests cover incomplete tool exchanges, model-provider separation and expiry of retired conversation files. Automatic compaction uses Pi’s defaults. A forced compaction run and provider cost comparison are still pending.
