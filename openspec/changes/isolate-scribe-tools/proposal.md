## Why

Alexandria currently forwards the Scribe provider credential into the Pi container. Scribe needs a shell for editing, builds and debugging. Project commands should run independently of the authenticated model client.

## What Changes

Run the Scribe Pi SDK session as a trusted client using Alexandria's selected provider and model. Route all model-accessible tools into a disposable rootless Podman container. Nomarch reviews the resulting changes and independent check results.

## Impact

The Alexandria Scribe bridge and Nome's Podman runner need changes. Pi Web remains the configuration entry point.
