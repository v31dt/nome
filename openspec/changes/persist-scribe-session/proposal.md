# Keep Scribe’s working context for one approved change

## Why

A three-line lint correction can start with Scribe rediscovering the project, tools and previous decisions. Stop also discards edits made after the last completed attempt. The next Scribe needs to know which work actually survived.

## What Changes

- Give each approved handoff one private Pi conversation across check failures, Nomarch requests and resumptions.
- Save eligible in-progress source edits on explicit Stop. Resume from a matching conversation and workspace checkpoint.
- Keep the existing chat controls. Report whether Scribe continued a session, restored partial work or recovered from the last saved candidate.
- Use Pi’s native compaction and measure input tokens, cost and time to the first relevant check.

## Impact

Nome owns checkpoints and workflow state. The Pi adapter owns conversation persistence. Alexandria connects these to the current chat. OpenSpec and Git remain authoritative for scope, review and integration. This change requires only local files and the existing private Git repository.
