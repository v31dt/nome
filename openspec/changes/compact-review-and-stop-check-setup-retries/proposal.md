## Why

A Promik server handoff repeatedly consumed implementation attempts because the check container lacked npm script tools. Separately, Pi handoffs push full diffs and accumulated reports into Nomarch's context, sometimes clipping the JSON. Review should be compact and should inspect the actual candidate, not the live checkout.

## What Changes

Distinguish confirmed check-environment failures from candidate failures; keep the checkpoint and allow retrying verification with explicitly corrected settings. Replace bulk Pi handoff output with a short structured summary and revision-bound, read-only candidate inspection. Leave telemetry and the web workflow's diff presentation unchanged.

## Impact

Shared check runner and workflow, Pi Nome extension/tool contract, docs and regression tests. No changes to Promik or installation state.