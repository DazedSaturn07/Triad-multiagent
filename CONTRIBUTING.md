# Contributing to Triad

Triad is a Windows-tested Electron application with an orchestration engine shared across providers.

1. Install Node.js 22.16+ or Node.js 24 and Git 2.38+ (CI currently tests Node 22).
2. Run `npm ci` and `npm run build`.
3. Run `npm run dev` to work on the desktop app. Use **Settings → Execution → Offline mock workers** for a full workflow without provider credentials.
4. Run `npm run lint`, `npm run format:check`, `npm run typecheck`, and `npm run test:all` before opening a pull request. Run `npm run test:coverage` to check the 80% line coverage minimum and inspect `coverage/index.html`. Unit tests import workspace source directly. Desktop component tests use jsdom and a simulated Electron bridge. Git and SQLite tests use disposable local fixtures. Integration tests run separately against built packages.

Open an issue for changes spanning the renderer, IPC, and scheduler. Keep live-provider testing opt-in and use disposable repositories. Describe the affected workflow and include reproduction steps. Keep account credentials, Git worktrees, the local Triad database, transcripts, and generated installers out of commits.

On Windows, run `npm run package:win` to produce the installer and portable app in `apps/desktop/release`. This command generates the ignored `THIRD_PARTY_NOTICES.md` from the lockfile and bundles it with the license files. The **Windows distribution** GitHub workflow builds the unsigned artifacts and their SHA-256 checksums.
