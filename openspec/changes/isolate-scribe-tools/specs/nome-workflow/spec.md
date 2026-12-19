## ADDED Requirements

### Requirement: Isolated Scribe execution
The Alexandria integration SHALL keep provider credentials in its trusted model client. All Scribe tools SHALL execute inside one disposable rootless container per delegation. The client SHALL disable host tools and project-supplied extensions. The container SHALL receive only a disposable project checkout and use offline networking by default.

#### Scenario: Worker debugs a failing test
- **WHEN** Scribe edits code and invokes a project test
- **THEN** the commands run against the same disposable checkout without per-command approval.

#### Scenario: Project code inspects its environment
- **WHEN** a test inspects environment variables and mounted files
- **THEN** the provider credential, host home, container management socket and original repository are inaccessible.

### Requirement: Independent review
Nome SHALL provide Nomarch with the diff, independent check results and command exit codes. Detailed command logs SHALL be available on demand.

#### Scenario: Scribe submits a candidate
- **WHEN** Scribe finishes implementation
- **THEN** Nome runs configured checks in a fresh container and supplies their results for Nomarch's review before human-approved integration.
