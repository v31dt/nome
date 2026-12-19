## 1. Reproduce and prepare

- [ ] 1.1 Add a failing isolation test where a local lint binary is required before the first worker edit.
- [x] 1.2 Build and smoke-test the versioned development image. Verify Git, Python, compiler, Node and npm availability.
- [x] 1.3 Pass pinned setup and checks through Alexandria and show the networked preparation in the approval preview.
- [x] 1.4 Extract the fixed installer, validate inputs, prepare an isolated dependencies mount and protect staging and cleanup.
- [ ] 1.5 Test missing image, invalid lockfile, altered registry, changed install inputs, cancellation and retry without spending a correction.

## 2. Improve corrections and visibility

- [x] 2.1 Preserve actionable errors in long reports and supply the latest failure or review request directly to Scribe.
- [x] 2.2 Show setup and verification stages in Pi Web and record local timings. Test redaction and progress during long commands.
- [x] 2.3 Exercise lint failure, offline repair, fresh checks, Nomarch review and final human approval. Verify earlier edits survive.

## 3. Cache and release

- [x] 3.1 Add isolated dependency snapshots, input invalidation, atomic publication, disk limits and eviction.
- [ ] 3.2 Test warm reuse, image and lockfile changes, corrupt entries, cross-project isolation and worker tampering.
- [x] 3.3 Verify no generated dependencies enter Git even without ignore rules. Confirm a worker-modified test binary cannot fool independent checks.
- [ ] 3.4 Run Nome and Alexandria suites, including real Podman isolation and unchanged non-npm behavior. Record cold and warm timings.
- [ ] 3.5 Roll out while idle, verify progress on the next approved run and retain a rollback version.

## Verification

- Nome type checking and workflow tests passed locally, including check and review feedback and resuming verification after a setup failure.
- Eight Alexandria integration tests and two real Podman tests passed on the VPS staging release. The fixture used a public npm package with a local binary. A warm correction reused the dependency tree, and fresh verification passed after the worker modified its own installed binary.
- The small fixture took 1.35 seconds to prepare cold, 0.10 seconds to reuse, and 1.09 seconds to recover from a deleted cache tree. Independent verification took 1.65 seconds. These timings describe the fixture.
- The VPS image is built as `localhost/nome-pi:2`. The bridge and runner are staged in `~/.local/share/nome-vps/prepared.KVMNuP`.
- Rolled out the staged release after the SEO handoff was paused. Pi Web responded after restart. The staged tests used fixtures. The next live npm-ci handoff is pending.
