## 1. Check recovery

- [x] 1.1 Detect confirmed check setup failures, preserve the tested candidate and step, and avoid consuming corrections or running Scribe again.
- [x] 1.2 Allow explicit test-setup repair at the paused check step and preserve/offer npm-ci in saved repository test settings.
- [x] 1.3 Add tests for the observed missing npm tooling case, a true check regression, and resume with repaired setup.

## 2. Compact candidate review

- [x] 2.1 Return bounded structured summaries for Pi handoff status/review and surface only the latest relevant evidence by default.
- [x] 2.2 Provide revision-bound read-only file and path diff inspection; test stale revisions, literal path validation and no checkout mutation.
- [x] 2.3 Update instructions/docs and exercise the end-to-end handoff, review, and conditional publish flow. Run `npm run check` and `npm test`.