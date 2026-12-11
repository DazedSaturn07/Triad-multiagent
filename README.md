# Triad

Triad is a local desktop application that coordinates AI coding agents on a single Git repository. It turns a feature request into a dependency-ordered plan, has the plan critiqued, runs each task in its own Git worktree, reviews every diff, and merges approved work one branch at a time.

Triad works with any combination of providers:

- **CLI agents:** Codex CLI, Claude Code, and Antigravity CLI, with browser sign-in started from Triad.
- **Hosted model APIs:** OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, Mistral, DeepSeek, or any OpenAI-compatible endpoint.
- **Local models:** Ollama, LM Studio, vLLM, llama.cpp, or any OpenAI-compatible server on your machine or network.

One provider is enough. With several, tasks are spread across them, and a provider that fails its checks is skipped. An offline mock mode runs the whole workflow without any provider.

Triad integrates changes into the target branch after your approval. Triad's Git operations are local, and API keys saved in the app use operating-system encryption.

## Requirements

- Node.js 22.16+ or Node.js 24, with npm 10 or later
- Git 2.38 or later
- At least one provider, or mock mode

Windows 11 is the verified platform. macOS and Linux are expected to work but have not been verified.

## Quick start

```bash
npm ci
npm run build
npm start
```

To try the workflow without a provider, start in mock mode (PowerShell):

```powershell
$env:TRIAD_EXEC_MODE = "mock"
npm start
```

Then open a repository in **Projects**, add or check providers in **Settings**, and create a mission.

## Start your first mission

1. Choose **Open project** to open any local folder and plan a mission. To run tasks in Git worktrees, use a repository with a commit. **Initialize repository** can set one up in an empty folder.
2. In **Settings → Accounts**, choose **Add account** and complete the provider’s sign-in in your browser. On Windows, choose **Install CLI and sign in** if the CLI is missing. The app links to each official installation guide. Choose a model under **Connection settings** if you need a specific one.
3. In **Mission**, enter your goal, choose **Automatic** or **Choose workers**, set your concurrency, and optionally pick a separate Codex reviewer.
4. Generate the plan. In **Plan Review**, check the task dependencies and change individual worker assignments if needed. Approve and start the mission.
5. In **Integration**, inspect each eligible commit and approve its merge. When a dedicated reviewer is selected, its verdict is required first.

Triad supports up to seven saved profiles per CLI provider. Each account added in Triad has a separate CLI configuration directory. Antigravity account management requires Antigravity CLI 1.5.28 or later. In **Settings → Accounts**, use **Use in Triad** to choose which signed-in accounts can run missions, or sign out and remove an account. Antigravity and Google Gemini API profiles share a seven-profile cap.

## Windows downloads

Triad builds an x64 Windows installer and a portable executable. Find the files and SHA-256 checksums in the **Windows distribution** workflow artifacts when running from GitHub, or generate them locally with `npm run package:win`. The default build is unsigned. Git is required for worktree execution. Triad can install missing provider CLIs on demand on Windows.

## Commands

| Command                 | Purpose                                                |
| ----------------------- | ------------------------------------------------------ |
| `npm start`             | Run the desktop app                                    |
| `npm run dev`           | Run with hot reload                                    |
| `npm run build`         | Compile all packages and the app                       |
| `npm run lint`          | ESLint                                                 |
| `npm run format:check`  | Prettier check                                         |
| `npm run typecheck`     | TypeScript checks for every package                    |
| `npm run test:all`      | Unit, integration, and Electron runtime tests          |
| `npm run test:live`     | Live checks against your configured providers (opt-in) |
| `npm run audit:prod`    | Production dependency advisories                       |
| `npm run licenses:prod` | Generate `THIRD_PARTY_NOTICES.md`                      |
| `npm run test:coverage` | Measure unit-test coverage                             |
| `npm run package:win`   | Unsigned Windows installer and portable build          |

## Repository layout

```text
apps/desktop         Electron main process, preload bridge, IPC router, React UI
packages/contracts   Zod schemas, IPC contract, path and secret sanitization
packages/core        Orchestrator, state machines, scheduler, planner, context, review
packages/storage     SQLite repository and migrations (node:sqlite)
packages/git         Worktrees, merge previews, serialized integration
packages/adapters    CLI, API, and mock adapters
packages/testing     Fixtures, integration tests, live smoke and license scripts
```

## Documentation

[DOCUMENTATION.md](DOCUMENTATION.md) covers the architecture, provider model, data model, security model, IPC API, testing, and current status.

## Security

CLI agents run under your OS account and enforce their own permission settings. Worktrees isolate working copies, and Triad checks protected paths before committing worker changes. Use an OS-level sandbox for untrusted projects. See [SECURITY.md](SECURITY.md) for the trust boundary and reporting instructions.

## License

Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE).

See [Contributing](CONTRIBUTING.md) for development and distribution, and [Security](SECURITY.md) for private vulnerability reports.
