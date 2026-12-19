# Prepare Scribe’s workspace before delegation

## Why

During the server SEO correction, Scribe spent time searching for ESLint and TypeScript and trying to install packages offline. Nome had installed them only for the independent checks. The retry started with the previous code in Git, but the prompt left Scribe to find the failures in review.md.

## What changes

- Prepare dependencies before the first model call for approved npm-ci handoffs. Include Git, Python 3 and basic build tools in the default development image.
- Give Scribe the failed commands, actionable diagnostics and relevant review findings up front. Let it rerun checks freely offline.
- Reuse installed dependencies across corrections when inputs match. Keep code in the existing private Git history and discard each shell after use.
- Show setup, cache use, commands and independent verification in Pi Web. Pause on environment failures without consuming a code correction.

## Scope

Target the Nome runner and Alexandria Pi bridge. Keep existing human approvals, correction limits, credential separation and independent checks. No new service, permanent worker, unrestricted worker network, automatic push or deployment. Repositories without npm-ci retain their current setup. Start with root npm lockfiles.
