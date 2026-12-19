## ADDED Requirements

### Requirement: Change-scoped Scribe conversation
Nome SHALL resume the same private Pi conversation for compatible attempts on one approved handoff and isolate conversations across handoffs.

#### Scenario: A correction follows verification or review
- **WHEN** a check fails or Nomarch requests edits
- **THEN** Scribe receives its previous working context, current saved source and latest feedback in a fresh offline shell.

#### Scenario: Scope changes
- **WHEN** another repository, handoff or revised approval starts work
- **THEN** the worker starts with a separate conversation and cannot access earlier private session files.

### Requirement: Resumable partial work
Nome SHALL pair recoverable edits with a consistent conversation boundary before discarding a stopped implementation checkout.

#### Scenario: Stop during an edit
- **WHEN** the worker stops with eligible unsubmitted edits
- **THEN** Nome saves a private checkpoint and restores those edits on resume without marking tasks complete or applying work to the user checkout.

#### Scenario: Stop during verification
- **WHEN** the user resumes after stopping checks
- **THEN** Nome reruns verification against the saved candidate with the same correction count.

#### Scenario: Recovery after interruption
- **WHEN** the latest conversation or checkpoint is inconsistent with saved source
- **THEN** Nome restores verified source, reports the recovery point and starts fresh context when needed.

### Requirement: Private conversation lifecycle
Nome SHALL keep transcripts outside the project and worker, limit writing to one active attempt and retire the session when the handoff closes.

#### Scenario: Closed handoff
- **WHEN** the change is integrated or cancelled
- **THEN** Nome removes partial checkpoint refs, prevents future reuse of that conversation and expires its private transcript under the retention policy.
