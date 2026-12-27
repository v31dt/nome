## Why

The initial Hand off to Scribe dialog times out after 120 seconds, before Nome records the proposal. Missing the dialog should not mean recreating the exact plan.

## What Changes

Persist one pending proposal for each Pi session and target repository before opening the initial confirmation. Show pending proposals in status. Allow reopening the approval from the same chat without regenerating the inputs, and allow explicit discard. Keep separate sessions independent.

## Impact

Pi Nome extension, local private Nome state, help and tests. No changes to Scribe's execution, the standalone web workflow, or telemetry.