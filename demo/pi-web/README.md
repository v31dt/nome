# nome pilot in Pi

Add this directory as a project in PI WEB and open a fresh session. Trust this project if Pi asks, so it can load the extension from `.pi/settings.json`. Run `/nome-pilot` in the session.

Choose **Update the demo greeting**, approve the spec, and review the diff before approving integration. The pilot uses Pi's native question and confirmation dialogs, scripted agent responses, and real Git and OpenSpec operations in a temporary repository. The command cleans up that repository when it ends. It does not need any model requests, API keys, or Podman.

Node.js 22.20+, Git, and the dependencies installed at the root of the nome checkout are required. Run `npm ci --ignore-scripts` from the root if dependencies are missing.
