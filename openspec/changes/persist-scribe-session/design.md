# Scribe session continuity

## 1. Session identity and lifetime

Use a private directory under the handoff state directory, keyed by a SHA-256 digest of repository identity, handoff identity, change ID and approved revision. The approval revision stays stable as candidate and review commits advance. A revised approval starts a new conversation. For standalone workflows use the repository path, change ID and approved revision within that workflow’s state directory. Limit the first implementation to the Alexandria Pi adapter.

The host owns the directory (0700) and files (0600). Keep an empty stable client working directory alongside a sessions directory. Keep HOME, PI_CODING_AGENT_DIR, model configuration and provider credentials temporary per invocation. Mount only the disposable checkout and prepared dependencies in the offline worker. Keep the existing attempt ID for progress and diagnostics. The workflow serializes its attempts. Each launch writes to a unique file and publishes a sealed conversation only after Pi stops. The workflow moves its Git ref with a compare-and-swap, so even separate controller processes cannot publish competing candidates over the same revision.

## 2. Continue a Pi conversation

In integrations/pi/scribe.mjs replace --no-session with --session-dir pointing to the private session directory and --session with an explicit JSONL path inside a unique attempt directory. Pi creates the file on first use. Before continuing, copy the verified saved transcript to the new attempt path and open it with --session. Pi keeps the conversation ID from the saved header. Never select the most recent session globally. Verify these commands with the deployed Pi 1.10.0 JSON mode and a fixture provider before enabling persistence.

Pi can defer its first write until it has conversation content. Treat an absent first file as an empty session. Keep the current attempt’s JSON output parser scoped to this invocation. Test that resumed output cannot reuse an old completion. Preserve the selected model and tool restrictions on every launch. On an incompatible provider or harness change, start a fresh conversation from the saved code and handoff note. Keep the original transcript private to its provider.

Send the full approved task on first use. On retries give the current revision, restored files, latest check failures or Nomarch findings and the next action. Remind Scribe that the shell is fresh and to inspect current files before relying on old observations. Keep the required response schema each time. Retain the existing shell output limits and local logs. Use Pi’s automatic compaction. Test compaction under a small context window and measure the actual provider usage, including compaction calls. Avoid replaying raw logs or duplicating the transcript in prompts.

## 3. Pair conversation and files

In src/workflow.ts pass the stable identity and candidate revision through Alexandria to the worker. After each successful implementation, link the saved candidate to a known-good Pi session boundary and a short note derived from Scribe’s summary, checks and review. Seal each complete transcript prefix with a content digest using atomic rename. Put its identifier in the workflow state of the candidate Git commit. The commit binds the verified transcript to its source tree, and the previous boundary remains available until the ref update succeeds. A check or review commit by itself should keep the same conversation.

On explicit Stop during implementation, stop the model and shell, wait for the worker and mounts to close, then capture the checkout inside the existing checkout callback before Checkout.close deletes it. Extract the normal candidate path and protected-file validations for reuse. Store tracked edits, deletions and eligible new files as a paused checkpoint commit on the existing private handoff ref. Mark it as partial work so resume opens the precise source revision. Exclude ignored files, generated dependencies, credentials and protected OpenSpec files. Reject unsafe paths, submodules and invalid install input changes. Do not mark tasks complete, trigger checks or publish the checkpoint. Pair it with a complete Pi turn boundary. If the last tool was interrupted, omit the incomplete exchange and tell Scribe to inspect the restored diff.

On resume, rebuild the disposable checkout from the saved candidate and apply only a matching checkpoint. Refresh dependencies through the existing setup path. During setup, verification or review, pause at that step and discard temporary setup or check outputs. Resume checks directly. Preserve the correction count. Closing a tab has no effect on work. Explicit cancellation ends the handoff.

## 4. Recovery, cost and cleanup

On crash, invalid transcript, missing snapshot or mismatched revision, use the latest valid pair. Prefer the latest saved candidate over rolling back completed work. If only code survives, start a fresh Pi session with that code, the short handoff note and current diagnostics. Announce what was restored and whether unsaved edits may have been lost. Legacy handoffs start this way. Never claim an interrupted edit survived without verifying it.

Keep raw JSONL out of project Git, chat output and the worker mount. Keep only the latest valid partial checkpoint and its predecessor during publication. When work reaches final approval or is cancelled, retire its conversation against reuse. Partial checkpoints remain in the private candidate history. Proposed default retention is seven days for closed transcripts, pruned when Nome opens the workflow or Alexandria starts a later handoff. Preserve OpenSpec review history. Record aggregate usage and elapsed times without storing prompts in progress events.

## 5. Rollout

Exercise the real bridge with a fixture provider and rootless Podman first. Compare identical correction tasks with fresh and resumed sessions. Record total input tokens, provider cost when available, repeated inspection commands, time to first check and completion. A longer context can increase cost even if command counts fall. Tune compaction using these measurements. Stage on the VPS while existing runs finish. Enable for new handoffs first, then verify the next approved correction in Pi Web. Rollback uses the current fresh-session path and the last saved candidate.
