## ADDED Requirements

### Requirement: Check environment recovery
Nome SHALL pause verification on confirmed execution-environment failures without consuming an implementation correction. Nome SHALL allow an explicit check configuration repair and verification retry against the saved candidate without invoking Scribe. Unrecognized or candidate-caused check failures SHALL follow the normal correction rules.

#### Scenario: An npm script lacks declared tooling
- **WHEN** a configured check cannot run because a declared npm script executable is absent and no locked dependency setup was selected
- **THEN** Nome reports the check setup failure, saves the candidate for verification, and does not request another implementation attempt

#### Scenario: Verification resumes with repaired settings
- **WHEN** the operator resumes that paused verification without implementation findings and supplies a valid corrected check setup
- **THEN** Nome runs checks against the saved candidate and requests review only after checks pass

### Requirement: Compact Pi handoff with candidate inspection
Nome SHALL provide a bounded, valid structured Pi handoff summary with revision, status, changed paths and latest check evidence rather than automatically including the full diff and cumulative logs. Nome SHALL offer read-only, scoped inspection of files and diffs from the selected candidate, without publishing it before approval.

#### Scenario: Nomarch inspects a candidate
- **WHEN** Nomarch requests a changed file or its diff using the current candidate revision and a literal repository-relative path
- **THEN** Nome returns bounded content from that revision and leaves the working folder unchanged

#### Scenario: An inspection request names a stale revision
- **WHEN** the candidate revision no longer matches
- **THEN** Nome rejects the request instead of returning or reviewing a different candidate
