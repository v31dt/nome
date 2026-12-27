## 1. Pending state and approval

- [x] 1.1 Persist an atomic, owner-only pending draft before the first confirmation, scoped by Pi session and repository.
- [x] 1.2 Expose concise pending status, reopen exact proposal with the approve action, and support explicit discard without touching a running handoff.
- [x] 1.3 Revalidate target, references, settings, and current proposal; preserve existing approval and concurrency safeguards; clean up on replacement and durable start.

## 2. Verification and docs

- [x] 2.1 Test missed confirmation, a reopened Pi session, exact restored proposal, explicit approval before snapshot/start, and cleanup.
- [x] 2.2 Test independent sessions for one repo, same-slot replacement/discard, and stale target or duplicate-start rejection. Keep existing handoff tests passing.
- [x] 2.3 Update README and Nome tool guidance. Run `npm run check` and `npm test`.