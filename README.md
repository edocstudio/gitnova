<p align="center">
  <img src="docs/brand/readme-hero.svg" alt="GitNova — Git made simple. Every repository. Every change. By edocstudio." width="100%" />
</p>

<p align="center">
  A local-first desktop Git client for developers who work across repositories.<br />
  Built with Rust, Tauri, React and TypeScript.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-4b91ff?style=flat-square" alt="License: Apache 2.0" /></a>
  <a href="#project-status"><img src="https://img.shields.io/badge/Version-1.30.3-4c9aff?style=flat-square" alt="Version: 1.30.3" /></a>
  <a href="Cargo.toml"><img src="https://img.shields.io/badge/Rust-1.99.1-4b91ff?style=flat-square&amp;logo=rust&amp;logoColor=white" alt="Rust 1.99.1" /></a>
  <a href="docs/implementation.md"><img src="https://img.shields.io/badge/UI-English_%2F_Thai-56c7d2?style=flat-square" alt="UI languages: English and Thai" /></a>
</p>

<p align="center">
  <a href="https://gitnova.edocstudio.info/">Website</a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="#features">Features</a> ·
  <a href="docs/implementation.md">Documentation</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

**GitNova brings your repositories, branches and changes into one visual workspace.** Follow history in the Git graph, inspect a diff, then review the next Git operation in the same context. Local Git workflows work without a GitNova account or a cloud service. Hosting and CI connections are optional.

<p align="center">
  <img src="docs/screenshots/workspace-overview.png" alt="GitNova showing parallel Git history, branch and tag labels, and the selected commit inspector." width="100%" />
  <br />
  <sub>GitNova running against a real temporary Git repository. The screenshot uses a test fixture, not a company repository.</sub>
</p>

In Releases, select a repository and choose Configure release images. Map its container and overlays to a deployment branch. Settings → General controls which environment columns appear across repositories and their order. Rendering requires local kustomize or kubectl.

## Why GitNova?

- **See the story in the graph.** Trace branches and merges, inspect commits, and reach contextual actions with a right click or a double click.
- **Work across repositories.** Keep related repositories in a workspace, pin frequent projects, search the repository picker and retain graph context while switching.
- **Review the change before applying it.** See the source, destination and selected scope. Git writes are revalidated; consequential operations retain receipts and recovery evidence.
- **Keep your workflow local.** GitNova uses your installed Git and configured authentication. GitNova host accounts are optional and can also supply HTTPS Git authentication through the OS credential store; external Git credentials and SSH remain available.
- **Built for a small resource footprint.** Rust services use bounded Git workers, read budgets, caches and virtualized history/diffs. Performance and long-session RAM validation remain active work.

## Features

The following workflows are implemented in version 1.30.3. Availability does not imply production or cross-platform certification; see [project status](#project-status) and the [detailed limits](docs/implementation.md#current-limits-and-next-work).

| Area | What you can do today |
| --- | --- |
| **Workspaces** | Rename the workspace beside its picker dropdown, including case-only changes. Open, initialize or clone repositories, browse connected GitHub/GitLab repository lists with search over loaded pages, switch within one window, pin projects, and search a five-repository-per-page picker. Manage an entry from its `⋯` button or right click: edit its workspace display name, reconnect a moved repository folder, or remove it from this workspace without deleting local files. |
| **History & diffs** | Browse a virtualized graph with branch/tag labels and resizable columns; inspect side-by-side or unified patches and historical files. Enable Line authors for per-line author/relative-time annotations and exact commit details. |
| **Everyday changes** | Stage/unstage individual files or review Stage all, create a first commit with bounded per-file previews, amend the latest commit, edit current tracked UTF-8 files from a commit’s diff (up to 512 KiB, saved as working changes), or discard selected changes with recovery capture. Optional host-specific commit identities are configured in Settings → Connections, independently of authentication. |
| Repository terminal | Open a shell in the current repository/worktree from the graph; hide or end separate, bounded sessions |
| **Branches & remotes** | Set up a reviewed repository destination from Push; click the footer remote to review and change its fetch/push URLs when migrating hosts; preview checkout, fetch, pull, push, rename/delete branches, inspect local/upstream ahead/behind counts, and see open PR/MR indicators on branches through an optional matching host connection. Configure active-repository auto fetch in Settings → General. |
| **Merge & selected changes** | Review a merge commit or fast-forward, resolve supported text conflicts with [side-by-side block choices and a result draft](docs/milestone-84.md), cherry-pick/revert a commit, and review finish/abort. Optionally delete the local source branch after a successful merge. |
| **Stashes** | Save work, inspect saved entries in the graph, and apply/pop onto the current branch. [Large stashes use bounded per-file code previews](docs/milestone-85.md) while retaining complete reviewed scope. Recovery and conflict limits are documented. |
| **Submodules & worktrees** | Inspect branch-specific submodules, open their graphs, initialize/restore recorded versions, review forward updates from configured cached remote branches, and stage pointer changes separately; add submodules from a reviewed source or existing checkout, remove registrations while retaining child files/history, and sync selected child URLs; list, create, open, lock/unlock, repair, reattach moved folders and safely remove supported linked worktrees. |
| **Search** | Find commits by message, author, email or SHA; investigate literal file/code history and compare branch tips across the current repository, selected repositories or workspace. Investigation coverage is bounded and labelled. |
| **Production hotfix** | Right-click the deployed tag to open an isolated hotfix worktree. Prepare a whole-tree UAT request for `release`, verify its tagged commit and restore parked release work with the patch. |
| **Tags & collaboration** | Create/publish version tags, copy remote commit links, and create/open GitHub pull requests or GitLab merge requests. |
| **Workspace releases** | Compare confirmed production deployments and UAT release jobs across repositories. Filter pending manual actions and open the provider job from its evidence. |
| **CI visibility** | Display exact-commit GitLab pipelines and GitHub Actions workflow runs alongside checks/status in the graph, including available run numbers and links. The header bell lists current-HEAD GitLab manual/blocked actions with required, optional or unknown evidence and links to the pipeline. Global host/company connections and optional Jenkins integration live in Settings. |
| **Languages** | Switch between English and Thai from Settings → General without losing drafts or selection. |

CI evidence is tied to the exact commit and connected host. Jenkins results can appear when reported to that Git host; connecting a Jenkins account does not automatically discover arbitrary jobs.

<details>
<summary><strong>See commit inspection and the diff dock</strong></summary>

<p>
  <img src="docs/screenshots/commit-diff-overview.png" alt="A selected merge commit with file changes and a real side-by-side code diff in GitNova." width="100%" />
</p>

Captured from a temporary Git fixture using the real Rust core through the browser test transport. Native WebView and provider-account acceptance are tracked separately.

</details>

## Getting started

### Requirements

- **Rust stable 1.99.1**, Cargo, and an installed **Git 2.38+** executable.
- **Node.js 26.13.1 LTS (26.x)** and npm. The repository pins 26.13.1 in [`.nvmrc`](.nvmrc); the accepted range is declared in [package.json](apps/desktop/package.json).
- The [Tauri system prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS. The local macOS bundle targets macOS 13.0 or newer; see the platform validation limits below.

Rust is pinned in [`rust-toolchain.toml`](rust-toolchain.toml), Node in [`.nvmrc`](.nvmrc), and Python QA/license tooling in [`.python-version`](.python-version) (3.15.2). Use the pinned toolchains for reproducible local and CI checks. TypeScript 7 is installed locally through `npm ci`; do not install it globally. Python is needed for QA/license scripts, not by the installed app. See the [toolchain verification report](docs/audits/2026-11-07-toolchain-upgrade.md) for completed checks and unresolved security/attribution findings.

### Install the source-build tools first

The commands below build the native app from source. **`npm ci` installs JavaScript dependencies only; `nvm` manages Node.js only. Neither installs Rust or Cargo.** A built standalone GitNova app does not need Rust/Cargo/Node on the recipient’s machine; it still needs Git. Public installers are not available yet.

1. Install stable **Rust 1.99.1 and Cargo** using [rustup](https://rust-lang.org/tools/install/). Cargo is included with the Rust installation. Reopen Terminal afterward so the updated `PATH` takes effect. On macOS/Linux, an existing rustup installation can also be activated in the current shell with `source "$HOME/.cargo/env"`. On Windows, reopen the terminal and check that `%USERPROFILE%\.cargo\bin` is in `PATH`. If Rust is installed but no default toolchain is configured, run `rustup default stable`; update an older rustup toolchain with `rustup update stable`.
2. Install **Git 2.38+**, then the [Tauri prerequisites for your OS](https://v2.tauri.app/start/prerequisites/): macOS desktop development needs Xcode Command Line Tools (`xcode-select --install`, then finish the installer); Windows needs Microsoft C++ Build Tools and WebView2; Linux needs the distribution-specific WebKitGTK/build packages listed there.
3. Install a supported Node.js version and npm. With nvm, run `nvm install` followed by `nvm use` from the repository root. The `.nvmrc` does not install or select Rust.

On **macOS/Linux**, the official rustup installation commands are:

```sh
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"
```

Follow the installer prompts, then verify the versions below. `source` updates the current shell’s PATH; opening a new Terminal also activates a correctly configured installation. On Windows, use the installer linked in step 1 instead of these shell commands.

Before continuing, these commands must work in the **same Terminal**:

```sh
node --version
npm --version
git --version
rustc --version
cargo --version
```

### Run from source

Clone this repository, then run from its root:

```sh
# Optional, if you use nvm (first use installs the pinned Node version):
nvm install
nvm use

cd apps/desktop
npm ci
npm run doctor
npm run tauri dev
```

Open an existing repository by its absolute path, initialize a local project folder, or clone a repository from the workspace picker. Use **Cmd/Ctrl+O** to switch repositories and **Cmd/Ctrl+K** to search commits. **Cmd/Ctrl+,** opens Settings.

Drag the separators in the history header to resize Branch / Tag, Graph, Commit message, CI, Author and Date. Widths are saved on this device. Double-click a separator to reset that column; focused separators also support arrow keys, Shift+arrow for larger steps, and Home to reset. The Graph column retains enough room for its lanes and may require horizontal scrolling in wide histories.

`npm run doctor` checks basic source-build tools and prints installation/PATH guidance; it does not install tools, compile the app or certify every system library. `npm run tauri dev` and `npm run tauri build` run this check automatically and stop early when a required tool is missing. `npm run tauri -- --version` and other informational CLI commands remain available without the native-tool check.

`npm run dev` starts a browser preview; use `npm run tauri dev` for local Git access. The first native run compiles Rust dependencies and can take several minutes; later builds reuse Cargo’s build cache.

**Auto fetch** defaults to one minute for the active repository and can be disabled or changed to 30 seconds, 1, 2 or 5 minutes in **Settings → General**. It refreshes remote-tracking branches without pulling or changing local files. New attempts pause while hidden, offline, reviewing actions or running Git operations; failures back off quietly. Background HTTPS uses an already-authorized GitNova host account, while SSH uses the agent/config without interactive prompts. Use manual Fetch if authorization or a longer initial fetch is needed. Local Refresh remains a local reread.

### Start a local repository

Open the workspace picker and expand **Initialize repository…**. Enter a new folder or an existing project folder and its initial branch, then review and choose **Initialize & open graph**. The parent folder must exist. Existing project files stay unchanged and unstaged; GitNova creates no initial commit or remote. Make your first commit from Working changes and add a destination through Push when ready.

### Publish an existing local project

1. Open the local Git repository in GitNova. Select **Working changes → Stage all changes…**, review the listed files, then confirm staging. Ignored files stay excluded; submodules require their separate pointer workflow.
2. Enter a summary, select **Review commit**, inspect staged files, then **Commit staged changes**.
3. Select **Push → Add remote…** when no destination is configured. Use an existing clone URL or select a connected GitHub/GitLab account to create a new empty repository with an explicit owner, name, description and access level. Accounts are managed in **Settings → Connections**.
4. Review repository creation (if needed), then review and add the local remote. Creation and local configuration are separate effects; no code is sent by either step.
5. Review the Push destination and upstream choice, then confirm publication.

HTTPS Git operations can use the matching host account saved in GitNova Settings through a process-local credential helper and the OS credential store (Keychain, Credential Manager or Secret Service). See the [platform-specific background-access limits](docs/platforms.md#current-platform-specific-limits). Without a saved account, configured Git credentials remain available; SSH uses your agent. The token must have repository access and the required read/write permission. GitNova does not grant Git-host access automatically. See [first-project publication](docs/milestone-50.md) and [Push destination setup](docs/milestone-53.md) for bounds and verification.

For Windows/Linux setup and native installer commands, see [Desktop platforms](docs/platforms.md).

### Build a standalone desktop app

From `apps/desktop`:

```sh
npm run build:desktop
```

This verifies the native-target license inventory and builds with the **release profile** on macOS, Windows and Linux. The bundle embeds the UI and runs without a development server. On macOS the output is `target/release/bundle/macos/GitNova.app`; close GitNova before building. Candidates are ad-hoc signed, not notarized. This command does not install or publish them. See [platform prerequisites and license preparation](docs/platforms.md) and the [release candidate workflow](docs/contributing/release-candidates.md).

For macOS development diagnostics, `npm run build:local` still produces `target/debug/bundle/macos/GitNova.app`, with CPU-heavy first-party crates optimized at level 2 but debug assertions/information enabled. Keep debug and release results separate when measuring performance.

## Project status

**GitNova 1.30.3** is the owner-selected version for distribution and user testing. Everyday workflows are implemented; the broader multi-repository roadmap remains in progress. The version number does not certify signing, completed license review or manual acceptance on every platform.

| Platform | Current validation |
| --- | --- |
| **macOS · Apple Silicon** | Local development, debug packaging and targeted native smoke checks have been exercised. |
| **Windows x64** | 1.3.1 full Windows CI, credential-store checks and installed NSIS startup/reinstall/uninstall passed; [verified installer handoff](docs/verification/2026-11-18/windows-installer/README.md). Unsigned; manual/provider acceptance remains separate. |
| **Linux x64** | Native desktop CI, OS credential store and release-profile installer builds are configured. Hosted-run and manual native acceptance remain separate; see [platform setup and limits](docs/platforms.md). |

The [tag workflow](.github/workflows/ci.yml) and [release candidate workflow](.github/workflows/release-candidate.yml) share the [native checks](.github/workflows/native-checks.yml). Check the exact source and artifact evidence for each package. The Windows 1.3.1 handoff has not been published as a public download.

Git operations can encounter conflicts, configured hooks/filters, interrupted processes or external repository changes. Recovery references, snapshots and receipts have explicit bounds. Review the [workflow and recovery limits](docs/implementation.md#current-limits-and-next-work) before relying on them for important work.

## Roadmap

The graph remains the primary interface as GitNova grows. The architecture follows these phases:

| Phase | Direction |
| --- | --- |
| **1 · Workspace foundation** | Repository/worktree identities, memberships, switching and status. |
| **2 · Everyday Git** | Visual history, working changes, remotes and reviewed Git operations. |
| **3 · Submodules & worktrees** | Complete the remaining lifecycle and recovery workflows. |
| **4 · Search & archaeology** | Extend bounded file/code investigation into deeper archaeology. |
| **5 · Smart change preview** | Explain planned changes and their risks before writing. |
| **6 · Release intelligence** | Extend coordinated branch evidence into dependency-aware release investigation. |

Reviewed linear/root Rebase, optional Pick/Drop/Fixup/reordering on Unix, cousin branch points, clean merge recreation with up to eight ordered parents and text Stage/Unstage hunk are available. Registration staging and missing-worktree pruning use separate reviewed actions. Search can follow file renames and inspect gitlink dependency ancestry across registered repositories. Clean linked worktrees can be moved through a separate reviewed action. Search also offers [bounded committed-line attribution and root-package evidence](docs/milestone-82.md); neither certifies release readiness. See [current scope and limits](docs/milestone-80.md).

**Next priorities:** broader rebase/hunk support, remaining submodule/worktree operations, long-session performance/RAM measurement, and more recovery testing from real usage. SQLite FTS5 indexing is also planned; current catalog/index persistence uses JSON.

See the [architecture and milestone plan](docs/architecture/overview.md), [delivery priorities](docs/delivery-priorities.md) and [measured operation performance](docs/milestone-47.md). The published performance samples describe a local debug fixture, not a cross-product comparison or a latency guarantee.

The [2026-11-12 performance investigation](docs/verification/2026-11-12/performance.md)
separates debug/release core measurements, selection responsiveness and native
IPC. Its [machine-readable results](docs/verification/2026-11-12/performance.json)
include sample counts, median/p95 and explicit coverage limits.
The [2026-11-13 graph read follow-up](docs/verification/2026-11-13/graph-read-sharing.md)
records two fewer Git subprocesses per page and the remaining latency uncertainty.
The [full performance follow-up](docs/verification/2026-11-13/performance-full.md)
compares operation/read timings and frontend loading, with native release RAM
measurements and machine-readable results for the measured fixtures.
The [2026-11-15 display-read review](docs/verification/2026-11-15/performance.md)
records one fewer Git subprocess per normal graph page, timing variability and
remaining opportunities; it does not claim an overall latency improvement.

## Contributing

Bug reports, reproducible fixtures, documentation, translation and focused pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup, checks and the graph-first interaction rules. For suspected vulnerabilities, follow [SECURITY.md](SECURITY.md); do not post secrets or unpatched vulnerability details publicly.

All Git-writing test setup belongs in disposable repositories. Run build/test suites one at a time; focused checks are preferred during development.

## Documentation

| Start here | Details |
| --- | --- |
| [Usage & implementation reference](docs/implementation.md) | Workflows, commands, supported behavior and current limits. |
| [Local MCP](docs/mcp/local-server.md) | Optional read-only stdio tools and explicit repository permission. |
| [Nova CLI](docs/cli.md) | Promote selected file snapshots from source to destination through a reviewed PR/MR. |
| [Architecture](docs/architecture/overview.md) | Domain boundaries, stable identities and the roadmap. |
| [Interaction principles](docs/ux/workflows.md) | Current context, selected scope, next action and resulting state. |
| [Architecture decisions](docs/adr/) | Reviewed writes, recovery, search and bounded caches. |
| [Dependencies](docs/architecture/dependencies.md) | Technology choices, verification and licensing notes. |
| [Brand assets](docs/brand/README.md) | The original Orbital Nova identity and source assets. |

## License

Copyright 2026 Ittipon Bangudsareh.

GitNova is licensed under [Apache License 2.0](LICENSE). Third-party components retain their own licenses and notices. [NOTICE](NOTICE) contains project attribution; it is not a complete dependency-license inventory or a claim that distribution compliance has been audited. Local macOS builds include [collected license evidence and its explicit gaps](docs/licenses/README.md), checked against the lockfiles and built resources. Before redistributing binaries, follow the [distribution checklist](docs/contributing/binary-distribution.md).

The `Copyright [yyyy] [name of copyright owner]` line in LICENSE is the example in the standard Apache appendix, not GitNova's project notice. It is intentionally preserved. GitNova's actual copyright notice appears above and in NOTICE; edocstudio is the project's public brand.

<p align="center">
  <strong>GitNova · by edocstudio</strong><br />
  <sub>Git made simple. Every repository. Every change.</sub>
</p>

### Learn Git with GitNova

Read the [FAQ & guide](docs/guide/faq.en.md) ([ภาษาไทย](docs/guide/faq.th.md)), or open **Settings → FAQ** inside the app. Covers everyday workflows, submodules, cherry-pick, conflicts and recovery.

Release maintainers: see [release candidates and Linux signing](docs/contributing/release-candidates.md). Candidate packaging does not publish a release or certify license compliance.

### Updating the application version

The UI reads `apps/desktop/package.json`; Rust crates inherit
`[workspace.package].version` from `Cargo.toml`, and installer metadata uses
`apps/desktop/src-tauri/tauri.conf.json`. Synchronize all three, their lockfile
metadata and the current README version badge/status with one command (no
dependency upgrades, Git tags or publication):

```bash
cd apps/desktop
npm run version:set -- 1.0.4
```

After changing the version, regenerate the [license inventory](docs/licenses/README.md)
and rebuild/install the app to update the visible version. Editing configuration
does not update an already installed binary.

## Optional Local MCP

Use the standalone read-only [`gitnova-mcp` server](docs/mcp/local-server.md) with
stdio-capable MCP clients. Access is opt-in through a separate repository
allowlist; normal GitNova use needs no AI account. No client configuration is
changed automatically.

### Undo and Redo local commits

Use **Undo** beside the current branch to undo its latest unpublished commit
while keeping its files staged for editing. **Redo** restores that original
commit while the branch, files and staging still match the Undo result. Both
use a reviewed local operation with a recovery ref. Published/tagged tips are
blocked based on locally fetched refs; confirm the commit has not been shared.
See [workflow details](docs/ux/workflows.md#undo-and-redo-of-a-local-commit).
