# nome workflow

## Purpose

Coordinate requirements, implementation, and review across a human, Nomarch, and scribe on a single VPS.

## Requirements

### Requirement: Human approval precedes implementation

nome SHALL allow one active change per repository and require approval of a specific valid OpenSpec revision before scribe starts work.

#### Scenario: An approved spec starts the implementation

- **WHEN** the human approves the current validated OpenSpec revision
- **THEN** nome records the approved revision and queues scribe

### Requirement: Human approval precedes integration

nome SHALL require passing project checks, completed tasks, a favorable Nomarch review, and human approval of the reviewed revision before archiving the change and advancing its target branch.

#### Scenario: The target advances during review

- **WHEN** the human approves integration after the target branch has moved
- **THEN** nome preserves the change branch and leaves the target untouched

### Requirement: Git records workflow state

nome SHALL commit OpenSpec artifacts, workflow transitions, approval references, checks, and review findings to the change branch.

#### Scenario: A running change is interrupted

- **WHEN** the service restarts with a previously running change
- **THEN** nome exposes its last committed checkpoint for explicit resume
