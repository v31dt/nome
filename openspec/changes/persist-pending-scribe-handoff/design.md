## Context

`extensions/nome.ts` calls `ctx.ui.confirm` before writing handoff records or creating snapshots. `extensions/nome-project.ts` already resolves the user state directory and supports atomic private JSON writes. `extensions/nome-handoff.ts` provides session-scoped handoff records and checkout guards.

## Goals / Non-Goals

Keep the original plan until approved, discarded, or replaced by a new proposal for the same chat and repo. Provide recovery after reopening the same Pi session. Do not start Scribe or snapshot code before fresh approval. Do not alter the timeout globally, deployment, legacy approval flows, or usage telemetry.

## Decisions

- Use the existing `nomeState()` resolution (`NOME_STATE`, compatibility fallback, XDG user state), in a pending directory under the hashed Pi session's handoff directory. Key a slot by canonical target checkout, not basename or raw model input, so separate repos in one chat and separate chats for one repo stay independent. Persist a versioned unchanged proposal (id, description, complete artifacts, target and checkout identity/branch, requested workspace references, check profile and timestamp). No credentials, source snapshots, or generated state before approval. Atomic owner-only writes; replacement does not merge old inputs.
- Share validation/start logic between the normal delegate action and the reopened approval. Expose a short awaiting-approval indicator via status with change ID and target (even if a previous handoff exists), and make `approve` with the pending ID and repo where needed reopen the interactive dialog; no proposal/artifact resubmission required. Use `cancel` for explicitly discarding a matching pending proposal, with clear lookup rules so it cannot silently affect a different or active handoff. Preserve legacy actions when there is no matching pending proposal. Document how to reopen and discard.
- A false, timed-out, or interrupted dialog leaves the plan pending, without counting as approval. A later approval revalidates the target repo/checkout and branch, reference selection, active workflow guard, and availability/validity of the displayed check settings. Validate that the same pending proposal is still current before starting and use existing locking/checkout guards to prevent duplicate starts or stale dialogs. Do not silently substitute different plan artifacts or bypass confirmation. Save/start normally only after an affirmative dialog. Remove only the matching record once the workflow is durably started; if startup fails before that, leave the plan recoverable, without interfering with any active handoff. Keep cleanup scoped to the current session and repository.

## Risks / Trade-Offs

Timeout and explicit dialog dismissal can share the same false result, so retain the draft in both cases; discard is a separate explicit action. Do not persist secrets or add a background expiry mechanism in this change. Avoid reopening or starting a draft for a different checkout by accident.