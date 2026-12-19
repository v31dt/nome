## ADDED Requirements

### Requirement: Prepared offline workspace
Nome SHALL prepare the approved npm-ci environment before invoking Scribe and keep the worker offline and credential-free.

#### Scenario: First attempt
- **WHEN** an approved npm-ci change starts with supported locked dependencies
- **THEN** the worker can execute local project tools without installing anything and generated dependencies cannot enter the candidate commit.

#### Scenario: No setup selected
- **WHEN** a project has no approved npm-ci setup
- **THEN** Nome performs no automatic package installation.

#### Scenario: Setup fails
- **WHEN** dependency preparation fails before implementation or independent verification
- **THEN** Nome pauses at that step with a diagnostic and preserves the correction budget.

### Requirement: Reproducible corrections
Nome SHALL restore candidate edits from Git, provide the latest actionable feedback and reuse only pristine dependency snapshots with matching inputs.

#### Scenario: Lint fails amid warnings
- **WHEN** the independent lint command fails with errors followed by thousands of warnings
- **THEN** the next worker receives the command, exit code and actionable error excerpts alongside the previous candidate files.

#### Scenario: Worker changes a dependency
- **WHEN** Scribe modifies a local installed tool
- **THEN** independent verification and future attempts use dependencies unaffected by that edit.

#### Scenario: Lockfile changes
- **WHEN** a candidate modifies installation inputs
- **THEN** Nome invalidates the old snapshot and waits for approval before using new inputs online.

### Requirement: Visible preparation and verification
Nome SHALL report setup, cache use, worker activity and independent check progress through Pi Web without exposing secrets.

#### Scenario: Warm correction
- **WHEN** a correction reuses a matching snapshot
- **THEN** Pi Web shows reuse and the worker starts without a dependency download.
