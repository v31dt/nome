# Design and rollout

## 1. Prepare the approved environment

In Alexandria extensions/nome.ts, pass the pinned RunSettings setup, test image and check argument arrays through scripts/nome-scribe.mjs to integrations/pi/scribe.mjs. Show the install, network scope and offline verification in describeChecks. Never take a setup command from model output. Preserve the existing path when setup is absent.

Build a versioned default Node development image with Git, Python 3, make and g++. Use the same approved image for npm setup, worker commands and verification so Node and native dependencies match. Check the image locally before starting. Git is a tool inside the container. Checkout keeps its Git metadata outside the mount. Do not mount the host Git directory, SSH agent or credentials.

Extract the npm installer from PodmanRunner.checks in src/agents.ts. Before starting Pi, run the fixed command in a disposable rootless setup container.

    npm ci --ignore-scripts --no-audit --no-fund

Only setup gets network access. Give it a temporary copy of approved package manifests and lockfile, no project source, host npm config, model secrets or sockets. Validate registry origins before network use. Pause for unsupported inputs such as private credentials, local dependencies, workspace links or a required lifecycle script. Never silently enable scripts. If a candidate changes install inputs, require fresh approval before any networked install using those inputs.

Mount a private writable copy of prepared node_modules into the offline worker. Reject tracked dependencies, symlink mount targets and unsafe paths. Keep generated dependencies outside the checkout and remove the mount point before Checkout.stage(). Guard staging against generated dependency paths even without .gitignore. Clean up on failure, cancellation and restart.

## 2. Make corrections focused

In src/workflow.ts keep checking out the latest candidate commit. The previous implementation already survives this way. Carry the last independent failure or Nomarch findings from review.md into the next prompt alongside the approved commands, available tools and offline policy. Identify the revision and distinguish check failures from reviewer requests. Mark command output as untrusted data.

Capture the command, real exit code, first actionable errors with file and line, and final summary before truncation. Bound and redact excerpts. Keep verbose logs local. Ask Scribe to rerun failing commands directly, report any remaining failure and avoid unrelated warning cleanup. A passing worker command never substitutes for independent checks.

## 3. Reuse dependencies safely

First ship the cold install path. Then cache a pristine install per repository and change, keyed by manifest and lockfile contents, immutable image ID, platform, Node/npm versions and install flags. Publish only successful complete entries using an atomic rename. Give each attempt a private copy. Never write worker edits back to the cache. Evict on change completion or cancellation and cap retained disk use for paused changes. Treat missing or corrupt entries as misses.

Independent checks always start from a clean candidate checkout with a separate install. Do not reuse the worker’s dependency tree or generated build output. Persist code and feedback through Git only. This avoids stale files and long-lived containers across retries.

## 4. Progress and recovery

Reuse scribe-progress.json, local attempt events and Pi Web's existing tool update. Show messages such as “Installing locked dependencies”, “Reusing prepared dependencies”, “Running npm run lint”, “Last action · npm run lint exited 1” and “Verifying candidate · 2 of 4”. Record elapsed setup time, cache result, time to first check and command count. Keep credentials and raw output out of the status line.

Distinguish setup failures from code failures in both the worker and independent check paths. Pause at the failed step with a bounded reason and suggested remedy. Resume verification directly if only verification setup failed. Preserve the correction count across infrastructure retries. Keep cancellation and existing per-command limits.

## 5. Release

Run the isolation suite and bridge tests against a disposable repository and real rootless Podman before deployment. Compare cold and warm runs with identical inputs. Require zero worker install attempts and zero setup downloads on a warm correction. Record independent verification time separately.

Deploy the image, runner and bridge together when Pi Web is idle. Leave active handoffs on their current version. Check the next approved npm-ci handoff in Pi Web. Retain the previous image and bridge/runner versions for rollback. Never rerun or integrate the live SEO change as a test.
