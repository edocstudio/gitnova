# Workflow clarity across GitNova

Copy the repository web link beside its workspace entry or from the selected Releases inspector. Both use the repository’s origin (or its sole remote) on demand so sharing another project does not switch the active checkout.

## Shortcuts and local paths

History and Releases already have stable navigation. Expose their key equivalents
in the existing FAQ, reachable via F1, and leave editor and terminal keystrokes
alone. Dropping one local folder onto the open-repository field fills the path.
Opening remains explicit. An empty submodule list keeps Add and Refresh visible
and defers bulk controls until there are checkouts to manage.

## Everyday navigation and review

History remains the workspace. Keep repository, branch, sync direction and pending
changes visible together. The graph cannot search individual file paths within a
commit, filter working changes or narrow a release matrix. Put those actions in
their existing lists and distinguish visible matches from the full action scope.
Keep file selection and drafts when a filter changes, and clear a search locally
before closing the surrounding view. Workspace and branch navigation should
remain keyboard accessible and preserve the existing review step for writes.

Long diagnostics must leave room to inspect history. Show a short status in the
existing banner, with details there for users who need the full message. Keep
the entire toolbar reachable in narrow windows and give dialog actions, focus,
scrollbars and loading states consistent treatment across themes and languages.
Use the current Settings tabs and existing help for preferences and shortcuts.

## Git authentication

The graph cannot identify which key an SSH agent can offer or accept a private token.
Keep the two methods together in Settings → Connections. The token action opens the
native prompt for a specific HTTPS host. An optional local SSH agent check reports
only availability and key count. It cannot confirm access to a server. Users manage
keys in their system agent or SSH config and register the public key with the host.
An API account is still needed to browse private projects, PRs and CI over HTTPS.
Keep the optional commit author form collapsed within each host so a long account
list stays scannable. Load it on first expansion and retain edits across collapses.

Show the method beside a draft URL so the user can catch a mismatch before review.
Clone and first Push open Connections directly and preserve the draft when returning.
The hosted picker offers SSH only for a provider-supplied address matching the
account host and project. For aliases, other hosts or custom paths, paste the full
URL. Keep the exact port. Changing the selection only edits a draft. Existing remotes
still require explicit review and confirmation in Edit remote endpoint.

## Kustomize image versions

Use the existing repository Settings and workspace Releases views. Configure a deploy
repository in the same workspace, a local or fetched remote branch, two overlay
directories, and the application container. Each refresh resolves one commit for
both environments. Display rendered configuration beside deployment evidence.
The image identifies desired state and does not identify the application's Git commit.

## Workspace releases

Releases compares environment image mappings across the workspace. Each column shows the configured image and its configuration date. Production can also show a successful GitLab production deployment or an explicit local confirmation. Branch pipeline and Jenkins job statuses have no environment mapping and are omitted.

## Promote selected files

The Changes dock supplies the files and opens a review from the existing graph
context. Promotion needs source, destination and file selections for a separate
remote comparison, so use a focused dialog instead of mixing those inputs with
the historical diff or adding permanent navigation. Preselect the focused file.
Show the pinned commits, complete file actions, diff and committer before
publication. A selection that already matches the destination ends with an
informational result. Present branch publication and PR/MR creation as separate
confirmations. Match provider accounts already saved in Settings → Connections.
Keep the user's checkout and index in place through the isolated Git engine
shared with [Nova CLI](../cli.md).

Product direction, 2026-10-25: make every GitNova workflow clear, ordered and consistent. Apply this rule to future workflows, using original interactions and visual assets.

## Interaction contract

Every flow answers: Where am I? What is selected? What will change? What is the next action? What happened? Preserve the graph as the common context and show only relevant detail. Prefer stable positions and direct verbs to a new screen, wizard or large instructional introduction. A disabled action must have a nearby explanation. Empty groups convey state; do not remove a stage of the workflow because its count is zero.

Maintain one primary action per decision, with exact scope in its surrounding context. Keep content selection separate from mutation. Show pending state and prevent duplicate writes. Preserve drafts and selection when inspecting content or returning from a review. Treat errors and stale previews as states with a clear recovery action, never as success. A blocked prediction must not describe a computed outcome; a dirty-state blocker leads to the existing Working changes inspector. Historical file counts come from complete metadata rather than bounded patch text. Confirmation remains bound to reviewed Git state.

## Existing flows

Fetch imports remote branches and tag names absent locally. Existing local tag
names are excluded from the fetch refspecs, including names whose remote object
differs. They are never force-updated or deleted to make Fetch succeed. Manual
and background Fetch share this policy and retain atomic ref updates: a concurrent
conflicting tag creation still fails safely. Refspecs use stdin rather than an
unbounded command line. Remote tag inspection remains separate from local tag
ownership; no branch checkout, index update or automatic integration is implied.

Repository entry management belongs in the existing workspace picker because
the graph cannot represent an unavailable checkout or edit workspace membership.
Each repository row exposes one labelled actions button (`⋯`); right click opens
the same focused dialog. A modal keeps management visible instead of placing
it below a potentially scrolling repository list; no graph row exists for an
unavailable checkout. The repository name and original path remain visible
independently of editable fields. Display names are workspace-local labels, not filesystem
renames. Folder updates validate a repository root before saving catalog data and
use fresh UI membership identity for a changed location. Removal has an explicit
confirmation naming the workspace and preserves files, Git history and other
workspace memberships. Active Terminal sessions and unsaved drafts block folder
changes/removal; plain label edits remain available. The Remove action always
opens its confirmation even when fields are blank. An active Terminal can be
ended from the same dialog, with explicit confirmation that running commands
will stop; cancellation keeps it running. No permanent panel or new
navigation item is introduced.

| Flow | Context and sequence | Result and next action |
| --- | --- | --- |
| Workspace | Existing workspace picker → choose repository, or enter an existing repository path | Graph switches to that repository; cached context restores |
| Graph actions | Right click or keyboard menu on a commit/ref → exact action and preview → confirm | Checkout/ref creation updates the same graph; double click opens the unambiguous checkout preview |
| Commit search | Cmd/Ctrl+K → explicit current/selected/workspace scope → repository-labelled results → choose commit | Exact graph row and existing inspector/diff open without checkout; partial coverage and failed navigation remain explicit |
| Language | Header Settings → General → English / ไทย | Current UI changes in place; preference persists, repository data and drafts remain exact |
| History | Branch / Tag → colored parent relationships → message → selected commit | Inspector describes commit and comparison; bottom dock shows selected file |
| Working changes | Branch + change count → Unstaged / Staged groups → inspect selected file below → stage or unstage | File moves to the appropriate group; counts and next commit scope update |
| Merge | Graph source → predicted paths/conflicts → explicit start → resolve/review in Working changes → staged review and Finish | Two-parent commit or explicit fast-forward; native abort saves edited/staged work to its reviewed recovery location |
| Cherry-pick / revert | Graph commit → selected parent for merges → preview delta/inverse → start → resolve and staged review → finish | New single-parent commit; original authorship retained for cherry-pick, history preserved for revert; reviewed saved-edit abort |
| Stash | Stash/Pop beside Working changes or select a saved graph row → current branch and file scope → confirm | Saved work with retained recovery; Apply keeps entry, Pop removes only after success, Drop preserves a recovery ref; conflicts remain for Git resolution |
| Commit | Staged group → summary and optional description → staged diff review → explicit commit | Receipt and new graph commit; unstaged work remains outside the commit |
| Local branch | Choose local branch → source/target and affected paths/submodules → confirm switch | Branch context and graph update; protected work remains intact |
| Remote branch | Choose remote → fetch latest → local create/fast-forward preview → confirm | Local tracking branch and graph update; divergence explains why integration stopped |
| Related repository | Existing repository picker → inspect submodule/worktree identity and state → open | Graph opens that child/worktree without conflating it with a workspace group |
| Recorded submodule | Related item → Initialize or Restore recorded → compare parent INDEX and checkout, local work and source → confirm | Child reaches the reviewed revision; parent index stays intact and related state refreshes |

## Working-change layout

The existing workspace picker lists at most five repositories per page, with search across registered repository names and local paths in the current workspace. The graph only represents the current repository, so repository discovery/navigation belongs in this existing picker rather than another graph panel. Previous/next and clear-search controls are necessary for this requested bounded list, not new global navigation. Filter first, then paginate; pinned entries retain priority and recency order is stable. Open the selected repository's page by default, reset to the first page on a query change, and preserve context when changing language. Show paths so equal folder names remain distinguishable. Read Git status only for visible entries, using bounded workers; search/pagination does not scan the filesystem or load every repository's status. Existing Add/Clone and graph selection flows remain in place.

Use the existing right inspector for the two file groups and composer, and the existing bottom diff dock for code. Both Unstaged and Staged headings remain visible with counts and explicit inclusion semantics. Each group scrolls independently so a long unstaged list does not bury staged files. The composer stays after these groups in a stable footer, including during review. Remove marketing copy and inline code beneath the composer, which previously forced users to scroll past the next action to inspect evidence.

Selecting a file changes the dock, not commit membership. Stage/unstage acts on a named file with a validated preview token. A file with both staged and unstaged content appears in both groups; its scope is explicit. Summary/description remain a per-repository draft. Review shows the actual staged patch in the same dock; staged-file selection can inspect each included file without leaving review. Changes to the reviewed state invalidate confirmation. Bulk stage/amend were outside that initial layout refinement; reviewed discard is specified below. Owned pending operations now separate staged and unstaged files and offer reviewed per-file/all-file unstage in the same inspector (ADR 0021). This index-only action keeps working files and the operation pending.

## Review criteria

At narrow desktop sizes and with long file lists, both groups and the next action remain discoverable. File selection, stage, unstage, review, return to edit and commit form a coherent sequence. Switching repositories preserves drafts and cannot display the previous repository's diff. Existing graph, branch/remote and fixed split-diff behavior must keep working. Verify with actual temporary Git repositories; screenshots alone cannot prove behavior.

Graph action coverage, remaining important operations and double-click ambiguity rules are maintained in [graph-actions.md](graph-actions.md).

## Linked worktree creation

Right click the exact graph commit → Create worktree here → choose new/existing branch or detached HEAD and an absent absolute destination → Review → Create. Show source, canonical destination, exact revision, target branch, complete path count and uninitialized submodule pointers. Occupied branches, existing destinations and stale reviews cannot confirm. Creation preserves source selection/drafts; use the existing Related repositories item to open the result. A failed native checkout may retain files/branch/metadata and must not suggest that automatic rollback occurred.

## Saved work and interrupted operations

Saved stashes are typed rows in the existing graph, anchored to their recorded base; they open the existing stash inspector directly and never act as ordinary commit checkout targets. Unknown/unloaded bases and bounded coverage remain visible. Search/scroll account for saved rows without indexing stash implementation parents.

Merge method is selected inside the existing graph action preview, without another menu item or panel. The Merge action defaults to Create merge commit: even when the source descends directly from HEAD, explicit start prepares `--no-ff --no-commit`, and reviewed finish records both parents. Fast-forward only is a separate explicit choice in that preview; it moves the branch without a new commit and refuses divergence. Changing the choice invalidates the old preview. Both are valid Git operations and the graph renders the resulting actual parents. Existing fast-forward history remains linear; do not invent a junction or rewrite history to make a visual match.

The context status distinguishes an operation pending/incomplete from a clean working tree. A blocked second start returns to the existing operation. Incomplete owned sessions reuse the abort-review position for explicit session cleanup when native Git is no longer active and original branch/HEAD match. Archive only the app record; retain files, staging and recovery tips. Show the preserved Working changes afterward. Large merge code previews can be partial while the full staged tree remains explicit and immutable; replacement/abort recovery limits remain separate.


## Direct Stash/Pop

Right-click a saved graph row (or use Shift+F10), then choose Remove saved stash
to review that entry in the existing stash inspector. The same action is visible
in the restore review above the file list. Confirmation removes only the selected
stash from the list and keeps its recovery ref. Its recorded object and stash
position are checked again before removal. Working files and staging stay in place.

Use the two current-work actions beside Working changes. Stash opens a compact scope review; Pop directly reviews the latest saved entry on the current branch. An older graph stash opens its own Pop review. No Apply/Pop/Drop mode selection is required for the normal path. Keep the destination branch prominent and place index/recovery choices under optional details. Completion returns to the actual working files; preserve drafts and conflict guidance. Stash glyphs reserve lanes beyond every real Git lane, including incoming/outgoing strokes. See ADR 0016.

Zero changed files does not mean an active merge has ended. After discarding a merge result, Pop remains protected until the user explicitly finishes or reviews/confirms abort. The stash inspector's existing recovery action names the owned pending operation and leads to its current Working changes inspector. After a known Discard result, an empty pending operation emphasizes existing abort review; a legitimate no-ff merge with zero net file changes instead keeps reviewed Finish primary because it still records both parents. Do not automatically abort, delete Git markers, close an active session or replay Pop. Revalidate open stash previews on changes to the live checkout/operation context, retaining the selected file and saved comparison; only an explicit new confirmation writes to the current destination.


## Linked worktree removal

Workspace picker → Related repositories → exact worktree → Remove worktree… → folder, branch/commit and affected workspace entries → Remove checkout. The current/main checkout cannot be removed. Dirty or ignored files, hidden index flags, locks, submodules and pending operations stop the workflow with a reason. Cancel keeps everything. Success removes that clean folder and its reviewed workspace entries, preserves its branch/commit and leaves the source graph and drafts open. Partial native/catalog outcomes retain the plan and recovery ref and require inspection before any new review.


## Discard selected changes

Working changes trash → explicit branch, selected paths and Unstaged only / Staged and unstaged → inspect files in the same dock → confirm the matching reviewed scope. Right click or Shift+F10 on a file chooses a single-path review. Cancel retains the composer draft; completion returns to actual Working changes and preserves the draft, HEAD and unrelated files. Original raw content, selected staged blobs and index are saved privately before writes. Untracked selected files are removed explicitly; ignored files and nested repositories are not swept by clean. Stale scope/content cannot confirm. Partial failure retains recovery and leads to inspection rather than retry.

Submodule changes show a real gitlink diff. Reuse Restore recorded version inline for checked-out-vs-recorded commits; dirty child content must be reviewed in the child graph/Working changes. Discard never recursively resets child content.


## Submodule pointer versus child files

Working changes identifies a gitlink as a Submodule item. Its existing inspector distinguishes parent commit, parent index and child checkout, with separate commit-changed, pointer-staged and uncommitted-child states. Open submodule leads to its real graph/Working changes; double-clicking the row has the same navigation effect. Commit/discard files inside that child, then stage the resulting commit pointer in the parent when ready. Parent file/item counts do not imply a count of files inside children.

Stage/Unstage pointer uses the same submodule review surface and existing row context menu. Review shows the exact parent-index SHA transition and that child files remain outside the parent commit. When only child files are dirty and its commit equals the recorded pointer, the selected row action opens the child rather than offering an ineffective file-stage operation. Pointer modifications can be reviewed and committed in the parent while child edits remain untouched. Generic submodule add/remove/type-change commit blockers remain. Restore recorded is a separate child-checkout review with dirty/unpushed-work protections; it never means discard all child files.

## Submodules in branch context

The graph's collapsible Submodules group lists clean and changed submodules for
the active parent checkout. Its heading names that branch. Click a module name
to open its graph; Manage or right click reveals the existing reviewed pointer
and recorded-checkout actions. Parent commit, parent index and child checkout
remain separate. Switching the parent branch refreshes this list without moving
the child checkout. See ADR 0029 for read lifecycle and bounded layout.

If the direct .gitmodules declaration has no gitlink in either HEAD or the
index, show it in this same group. A recorded commit does not exist yet.
Review the resolved source and path, then download the default branch without
staging. Stage registration reviews the checked-out commit separately. An
existing checkout starts at this second step. Keep staged removals in their
recovery workflow. Never include declarations in Initialize all.

## Diverged Pull

After fetching, a divergent current branch offers Review merge in the same Pull
review. Carry the fetched remote OID/ref and the reviewed local branch/OID into
the existing merge preview, then explicit Start → staged/conflict review → Finish.
A context change stops confirmation. Native Pull remains fast-forward only; no
automatic merge/rebase/reset/stash is performed. Hide uncomputed path counts on
blocked previews throughout Pull, remote branch selection and graph checkout.

## Tags and provider requests

Right click a commit → Create tag → exact revision/type/message review → Create.
Push tag is available in that result and on the tag's graph menu; publish one
immutable tag object after live destination review. Existing branch Push excludes
tags. Right click a local branch → Create/open PR or MR → remote/host/account →
source/target/title/body/Draft → review → explicit Create or Open existing. Missing
publication hands off to reviewed branch Push and preserves the request draft on
return. Provider result details stay in this existing graph review. See milestones
37/38 for current verification and follow-ups.

### Fetch placement

Fetch remains in the existing branch picker under Remotes, beside each remote.
The duplicate toolbar Fetch beside Pull is removed. Both paths used the same
fetch operation; the picker makes its remote scope explicit without a second
entry point. Pull still fetches before reviewing integration into the current
branch. Local Refresh only rereads local state.

Auto fetch is a global preference in existing Settings → General, defaulting to one minute with Off/30 seconds/1/2/5 minutes choices. This persistent policy does not belong in a commit action; no new panel, toolbar item or duplicate Fetch button is introduced. Only the active checkout’s upstream remote, otherwise origin or its sole remote, is fetched. Ambiguous remotes without that fallback and bare repositories are skipped. Scheduling waits until the interval elapses, pauses new starts while hidden/offline/in an action review, and defers after foreground writes. A small existing-context status shows running/completed/paused state, with details on hover rather than error dialogs. Graph refresh preserves selection and scroll. Native operation locks and pending-operation checks independently protect the transport.

Failures increase the delay exponentially up to fifteen minutes. Each background fetch or remote inventory request is bounded to twenty seconds. Another attempt waits for completion. Already-running requests may finish after the window is hidden or the setting is disabled. Fetch refreshes remote-tracking refs and imports tags, including annotated tags, for graph labels. It never force-updates or prunes local tags. A full fetch checks the selected remote's advertised branches and removes outdated remote-tracking refs when its fetch mapping is standard. A branch-specific fetch keeps other tracking refs. Fetch does not pull, fetch submodules, write FETCH_HEAD or create per-minute recovery receipts. Authorize a saved HTTPS account or SSH host/key manually first; background work never invokes interactive credential fallback. Custom core.sshCommand wrappers are reserved for foreground Git; background SSH uses standard ssh with the user’s SSH config/agent, BatchMode and strict host verification. Fetch requests atomic local ref updates: a conflicting existing tag rejects the ref update instead of overwriting the tag or partially updating branch refs. Downloaded objects may remain after failure; this does not make network activity or multiple-repository fetches atomic.

### Branch deletion from the graph

Right-click the exact local/remote branch badge → Delete local branch… or Delete
remote branch… → review the branch, commit and recovery → confirm. Local deletion
reuses the existing ref review directly, removing the hidden Manage step. Remote
deletion uses the same graph action surface and explicitly names one live push
destination. It never also deletes a local branch. Require a matching fetched
commit, preserve a local recovery ref, refuse the advertised default branch and
use an exact expected remote OID for server-side compare-and-delete. Keep cached
tracking refs untouched when fetch/push destinations differ; custom fetch mappings
require separate inspection and block deletion here. Unknown
network outcomes require inspection before retry; server protections remain in
force. If the server branch moved or disappeared, the existing deletion review
offers a refresh of that one cached label. When fetch and push share the same
destination and standard mapping, it fetches the new tip or clears the absent
branch's local tracking ref. It preserves local branches and tags. A moved
branch must be selected and reviewed again before it can be deleted. No
combined/batch deletion or new permanent navigation is introduced.

### Hosted request direction

The existing PR/MR graph review shows Source → Target above its form, review and
result. Source and target branch fields are visible before account connection;
connection must not hide the request's direction. The checked-out branch is
labelled separately and never presented as an inferred target. An empty target
remains the provider default, explicitly unresolved until Review returns its
actual name. Keep the user's chosen target and project across connection and
Push handoff. This rearranges the existing form without new navigation.

### Quiet submodule refresh

Keep submodule rows and count in place during background reads. Show the initial
loading line only before any successful snapshot; explicit Refresh uses the
existing heading icon, without inserting a new row. Background discovery runs
at most once per minute, pauses when hidden/collapsed/managing/writing and
coalesces focus/visibility events within 30 seconds. A parent graph reload (such
as explicit Refresh or an app write) still revalidates immediately; unrelated
working-file token changes no longer trigger recursive discovery. Branch/repo/HEAD
changes remount the context and discard late responses. Unchanged snapshots keep
the existing row state; failures retain and label the last known state. All
mutation previews continue to validate live Git state.

Quiet-refresh verification: 3 real-Git browser scenarios passed (branch context,
late response isolation, and timed background/manual/failure behavior), plus 26
frontend checks. The timer test confirms the former 15-second read is absent,
background reads keep section height stable, focus events are coalesced and
manual recovery detects real edits inside the child. The local macOS bundle at
`target/debug/bundle/macos/GitNova.app` passed TypeScript/native build and
signature/embedded-asset verification.

### Repository toolbar placement

Workspace/repository switching and universal search stay in the global header.
Move the existing Branch, Pull and Push controls beside Repository history and
the selected repository name: they act on this checkout, not the whole workspace.
Retain their current callbacks, state guards and preview flows. Keep operation
status to the right on wide windows and on a stable second row on narrow windows.
No duplicated actions or new navigation are introduced. Increase only the header
logo footprint to 44px (40px on narrow windows); keep the native icon artwork.
Footer credit becomes GitNova · by edocstudio, with the app version displayed
in the header (1.0.1 from the desktop package manifest).

### Reviewed Amend

Use Amend last commit in the existing composer. Preserve the ordinary commit
draft in a separate state and prefill the original message without reading its
whole historical patch. The selected HEAD, preserved author/parents, staged delta
and recovery ref appear in the same review and diff dock. Message-only amendments
are explicit; referenced tag/cached-remote history requires acknowledgment before
confirmation. A changed HEAD requires selecting Amend again. Keep confirmation
visible in a scrollable composer at small window sizes. No new screen or global
button is introduced; no automatic push or reset follows the replacement.

### Global CI connections and shareable commit links

Header Settings → Connections → company/host profile. Add GitLab or GitHub HTTPS origin and connect the saved account; optionally attach a Jenkins controller and username to that company. No repository, branch, SHA or job is required to connect. These are global account scopes, shared by matching fetch remotes across all workspaces. Keychain holds tokens; the Settings list holds only nonsecret host/account mapping metadata. A global Disconnect confirms all-repository and shared PR/MR effects. Removing the automatic host mapping retains the saved credential, with that consequence explicit.

The graph CI column sits between Commit message and Author. Only visible commits are read, with exact SHA and native fetch-host validation, bounded caches and quiet polling that pauses while hidden. GitLab supplies the exact commit’s latest pipeline status and number when available, with commit-level status as a fallback. Hover shows its branch and last-check time; the existing commit context menu opens the validated pipeline URL. Pipeline data from a different SHA is rejected, even if displayed near that commit in a merge request. GitHub uses combined commit statuses plus latest checks and a bounded exact-SHA Actions workflow list. One matching workflow adds its display run number; multiple workflows, or a workflow whose state differs from the aggregate, use a count and list individual names, states and refs on hover. Context-menu links open each validated workflow run. Check evidence remains available with an incomplete marker when Actions metadata cannot be read; missing metadata cannot turn an otherwise unknown result green. Unknown, inaccessible and incomplete checks cannot become a false success. A late response cannot paint another repository. Settings does not load commit-specific jobs or list an active repository path. The selected commit inspector stays focused on commit evidence.

Jenkins connection verifies the controller/account separately from Git credentials. The graph includes Jenkins when it reports CI results to GitLab/GitHub. Controller-wide automatic job discovery is not implied by connecting an account, and the UI states this limitation. Legacy explicit job mappings remain stored; the native bounded/exact-revision Jenkins build adapter stays available internally and tested. No job/branch is silently inferred from a Git hostname and no build is triggered.

Copy commit link sits beside Copy SHA because a hash alone cannot open a hosted commit for another team. A single recognized remote copies directly; multiple remotes require selecting the intended project. Use the full selected SHA and a credential-free HTTPS URL without fetching, pushing or changing checkout. Successful copying does not claim an unpublished commit is accessible. If clipboard access fails, retain a selectable URL. Remote selection does not change Git's configured upstream.

### Merge and an already-correct submodule

Compare current/incoming/predicted child revisions in the existing merge review.
A tip difference is not a merge result. If prediction keeps the current pointer,
allow normal reviewed merge of the feature's other files without touching the
child. If the source is already included, preserve that reason and label the
existing disabled action Already included. Do not replace it with a gitlink
warning. Actual changed gitlinks or submodule conflicts remain blocked with exact
path/revision evidence and an honest app-limit explanation. Opening a child or
restoring an older pointer is not a prerequisite to bypass that limitation.

### Settings ownership

The upper-right header gear and Cmd/Ctrl+, open one Settings dialog. Persistent application, workspace and repository preferences belong there with explicit scope. Language and CI account connections are global. CI mappings identify the company/Git host and optional Jenkins controller, while credentials remain in Keychain; they do not identify the active repository or commit. The graph CI column continues independently after the dialog closes. Commit details contain commit evidence and actions, not connection setup. Keep Git action source/target, previews and confirmations in their existing contextual workflows. Settings must preserve drafts, selected commit, graph position and underlying action reviews when changing language; background keyboard/outside-click handlers yield to the native dialog.

## Cherry-pick/revert parent baseline and unrelated submodules

For a selected merge commit, retain explicit parent selection and show `selected parent → merge commit` beside the affected files. Changing this selection clears the old preview and disables Start until the new preview arrives. Do not guess a mainline parent.

A clean child checkout differing from the parent gitlink is distinct from uncommitted child files. For an unrelated cherry-pick/revert, show the recorded and checked-out commits in the existing action review and preserve both. Do not stage or update that child. Verify the preserved state throughout Start/Finish/Abort; actual submodule/layout changes retain their separately reviewed workflow.

## Optional source branch cleanup after merge

Offer a named local source branch checkbox, initially unchecked, in the existing graph merge review. Repeat the selected deletion in the finish confirmation; retain it across a pending session restart. Bind toggles to a new preview. Local cleanup follows verified merge success, including fast-forward, and retains the source tip for recovery. Abort, conflict and failed merges keep the source branch. A changed source or a source used in another worktree stays intact; cleanup failure is reported separately from merge success. Remote deletion remains a separately selected graph action.


## Initialize a local repository

Use the existing workspace picker alongside Add existing and Clone. Initialization has no commit graph yet, so the picker is the natural entry point; no new screen, navigation or permanent toolbar is needed. A collapsed Initialize repository form takes the full folder path and initial branch (main by default). Review displays the canonical destination and whether it creates a folder or initializes an existing project. Confirmation creates Git metadata, registers the repository in that workspace and opens its empty graph. Existing files remain unstaged; there is no initial commit, remote or network request.

The parent must exist. Existing repositories (including bare repositories, gitfiles and destinations inside a repository), files and destination symlinks are rejected. Initial branch names use Git ref validation. Execution rechecks the reviewed destination identity and exclusively reserves .git; it never reinitializes existing metadata. Empty templates prevent installation of user template files/hooks. Failure retains partial metadata/files for inspection, and registration failure directs the user to Add existing. Initialization is local only; remote setup remains in Push. Ignore/license templates, bare initialization and explicitly nested repository initialization are not provided by this form.


## Resize graph columns

Resize the existing Branch / Tag, Graph, Commit message, CI, Author and Date tracks directly from their header dividers. Column layout is a graph interaction, so no separate screen, toolbar button or configuration form is introduced. Drag a divider, use Left/Right (Shift for larger steps), or double-click/Home to reset that column. Header and all virtualized commit/stash rows use one grid definition and synchronized horizontal scrolling, including keyboard focus scrolling. Selection and vertical graph context are preserved.

Widths are device-local display preferences shared across repositories, persisted after a completed drag or keyboard adjustment. Defaults remain automatic until changed; each column can be reset independently. Malformed/unavailable storage does not prevent using the graph. Pointer movement is coalesced to animation frames; no Git read/write or network operation is requested by resizing. A compact initial graph width and adaptable lane spacing avoid reserving excessive blank graph space. Minimum graph width grows with the loaded topology so every lane and stash connector remains visible and node spacing stays readable. Narrow windows retain horizontal table scrolling instead of dropping columns.

### Contextual operation-lock recovery

A lock failure interrupts the current graph action. The activity disclosure hides the next step and previously required a separate refresh. Open the existing ownership preview in a contextual dialog when an explicit action encounters a GitNova operation lock. One confirmation archives an eligible stale lock and refreshes repository state. Active or uncertain owners remain blocked. Preserve files and drafts, and never retry the interrupted write automatically. Background fetch must not open recovery dialogs.

### Repository commit identity

The footer exposes the effective name and email for the current repository; the existing commit notice is only visible during composition. Clicking the footer opens the existing Settings → General surface at a repository-scoped identity form, without adding a separate dialog or tab. Saving updates local Git user.name/user.email atomically and enables an explicit GitNova repository override before connection identities. Linked worktrees share this setting; global configuration, authentication, and existing commits stay unchanged. The footer and compose notices refresh after saving and on focus.

### Submodule pointer confirmation

The inline pointer review was below the selected file and could require scrolling before confirmation. Stage/Unstage pointer now opens the existing preview in a focused contextual dialog directly from the file action, context menu, or submodule controls. No extra navigation or permanent panel is added. Show submodule path, parent branch, current parent index and target commit; explain that dirty child files are excluded. Cancel never writes. Confirm retains the native version/token checks, updates only the parent index, and refreshes the parent automatically.

### Edit a file while investigating a commit

The existing diff dock owns this workflow: no extra screen or navigation is needed. Edit file reads the current tracked UTF-8 working file, not the selected historical revision. The dock shows a read-only baseline beside the draft. Opening Edit file carries the visible diff location into the existing editor: prefer a visible changed row, select its text section, focus the draft cursor and scroll both columns near that line. Removed rows use a surviving new-side neighbor. Historical line drift is resolved with matching text and nearby context; unmatched locations fall back to the nearest existing line. This changes navigation only and preserves the current working-file and draft scope. Save changes only working bytes; staging and commits remain explicit existing actions. Missing files, binaries, symlinks, nested repositories, submodules and unresolved operations require their own workflows.

Large-file layout and full-document selection can stall the browser even below the native budget. Section navigation is therefore placed inside the existing editor (no new panel): only a bounded text section and its read-only baseline are rendered at a time, while Save writes the whole draft. Sections are editing chunks, not diff hunks; a line may span sections if unusually long. Oversized section paste is rejected without truncation.

The editor reads its byte limit from the native response; both normalized UTF-8 text and the saved file (including restored CRLF) must fit 4 MiB. Binary/non-UTF-8 files remain blocked. UTF-8 validation avoids allocating an encoded copy on every keystroke.

Syntax colors belong to the existing editor baseline and draft; no additional
screen, toggle or preference is needed. Grammars load on demand by file extension
for YAML, JSON, JavaScript/TypeScript (including JSX/TSX), Python, Rust, HTML and
CSS. Unknown types stay plain text. Highlighting parses only the visible section
(up to 65,536 UTF-16 code units), with at most 4,096 styled tokens; failures or
excess token density fall back to exact plain text. A section can start inside a
multiline construct, so its colors are a reading aid, not validation. React text
nodes render source without interpreting HTML. The native textarea retains input,
selection and clipboard behavior, and its colored mirror follows both scroll axes.
Light/dark palettes follow the existing General theme setting.

New terminal sessions print GitNova's own blue/cyan ASCII welcome and installed
version in the existing terminal buffer. Narrow terminals use a compact heading.
The greeting is display-only, never sent to the shell or added to command history;
hiding/reopening a live session does not repeat it. There is no login gate or
extra confirmation before typing commands. Repository context remains in the
existing terminal header/context line.

Up to four 4 MiB editor drafts remain in memory when navigating between commits/repositories; resume from the same file. Back to diff keeps changed drafts; Discard editor draft removes only the draft. Closing the application loses these drafts, with an unload warning. Save validates the checkout, staging and working bytes again; external changes require reviewing the updated baseline before retrying. Original raw bytes are retained privately under the checkout Git directory in `gitnova-file-edits`; these backups are not committed.

### Open branch requests in the graph

PR/MR evidence belongs beside the existing branch labels; no new screen or sidebar is required. Compact request icons show outgoing (`↗`) and incoming (`↙`) counts without squeezing branch names. Hover text and the existing context menu identify the provider request and complete source → target direction. Clicking a badge or using the row's context menu exposes existing requests with explicit source → target, draft state and links to the provider. Keyboard users can open that same menu with Shift+F10. Clicking never checks out, creates or merges a request.

Only open requests targeting the validated remote repository are listed. Match source project identity plus the exact remote branch or configured local upstream; same-named branches from another remote or fork are not outgoing matches. A fork request can appear as incoming on its destination. Unpublished local branches and tags do not imply hosted requests. Requests targeting another repository (for example an upstream project outside the selected fork) are outside this list's scope.

Use the optional matching global GitHub/GitLab connection. Read up to three 100-item pages per repository, cache up to 16 repository scopes for 60 seconds and pause refresh while hidden. Do not fetch per commit or block local Git while reading. Mark partial lists and stale/error states explicitly; missing credentials or failed reads must never be described as no open requests. Request creation invalidates its cached list.

### Hosted clone selection and submodule sources
Clone keeps its existing workspace picker surface. An optional Connections selector reads repositories from the selected provider account, with five visible rows, explicit next/previous pages and lazy network pages of 100. Search covers loaded metadata (at most 500); the URL input remains available for other repositories. Session caches retain at most eight host scopes for one minute and are cleared on account changes. No provider requests run while Clone is closed. Selecting a repository only fills the existing source field; destination review and confirmation still precede cloning.

Add submodule keeps the existing graph form. Its ordered fields explain the source repository first and the relative destination folder second, with an explicit source → destination summary. These are different Git inputs, not duplicate URLs. Initialize/add HTTPS authentication is restricted to the reviewed child source; SSH continues using the existing agent. Existing cached metadata and nonempty directories still require inspection rather than implicit deletion.

Discovery skips recursive parent status/HEAD tree reads for indexes with no gitlinks; it retains index parsing and branch/index consistency checks. This avoids unnecessary scans without caching dirty child state across write previews.

The read adapters use [GitHub’s authenticated repository list](https://docs.github.com/en/rest/repos/repos#list-repositories-for-the-authenticated-user) and [GitLab’s member project list](https://docs.gitlab.com/api/projects/#list-all-projects). Results depend on the connected token’s access. No token or credentials appear in selected clone URLs.

### Pull counts without a configured upstream

When the current branch has no upstream and its displayed comparison is
`origin/main`, Pull uses that same source in the existing review. Fetch the exact
remote branch, show `origin/main → current branch`, then reuse the existing
integration preview pinned to both tips. Default to fast-forward only; divergence
requires the explicit merge-commit choice. No upstream configuration is written.
Configured upstream Pull and separately reviewed Push destinations remain intact.
The existing review is sufficient; no new setup screen or settings are added.

### Carrying work across a local branch switch

The existing branch preview allows staged, unstaged and untracked work when every
changed path is disjoint from the source-to-target tree changes. Explain that the
work and staging follow the checkout. Overlapping paths and parent/child path
collisions, renames, hidden index entries, unsupported changes, occupied branches
and stale previews remain protected. Native Git switch retains its overwrite and
ignored-file protections. No automatic stash, discard or forced checkout is used.
Remote integration keeps its existing dirty-work protection.

### Checkout identity and equal tips

Use an explicit HEAD marker only on the checked-out branch label in the existing
graph. Other branches at the same commit remain stacked there: shared commit
position is not a checkout change. Local/fetched comparison equality uses `=`
with a named-ref tooltip, while nonzero divergence retains its numbered arrows.
This is a label change in existing surfaces, with no new screen, preference,
network read or Git mutation.

### Working-change prerequisites and return to the original action

Use the existing graph action/picker review for required preparation. Parent-work
blockers in checkout/create branch, local/remote branch opening, Pull,
Merge/Cherry-pick/Revert/Rebase, and Apply/Pop open the existing stash preview in
that context. Show the selected file scope and lazy per-file patch. No new screen,
permanent panel, settings or global navigation is needed. Cancel leaves the
original action blocked and offers review again. Stash requires explicit review
and confirmation; it does not run just because the action was selected.

After verified Stash success and refresh, regenerate the original action preview
with its entered name, target and method intact. Never replay the original write
or automatically Apply/Pop the saved work. Apply/Pop return to the originally
selected stash object, resolving its new index after another entry is pushed.
Untracked-file exclusions may leave work to prepare; do not pretend the tree is
clean. Stash errors or refresh failures do not advance the journey.

Creating a branch at the exact current tip can instead explicitly carry the
working files and staging; native Git validates that preview. Other-tip creation
and overlapping checkout changes require preparation. Fetch, Push, tags and
independent worktree creation do not need a clean source checkout, so do not add a
stash gate. Child-submodule dirtiness and dirty target worktrees are separate
repository scopes; parent stash cannot resolve them. Locks, unresolved conflicts
and active operations retain their own recovery/finish flows.

### Manual Fetch beside Refresh

Expose the existing graph Fetch action beside header Refresh so developers can
request remote updates without waiting for Auto fetch or opening the branch
picker. This shortcut reuses the existing remote-selection/error context rather
than adding a screen. A single/preferred remote fetches immediately; ambiguous
remotes require selection. Refresh remains a local reread. Fetch preserves local
branches, index, working files and selection. Share existing write-busy gates with
Auto fetch, disable repeated clicks and animate the icon while either fetch runs.

### Published branch comparison without an upstream

For the current branch without an explicit upstream, prefer the exact fetched
`origin/<local branch>` when present; only fall back to `origin/main` when the
same-name branch is absent. Equality shows `=` and zero pending commits, rather
than presenting already-published feature commits as still awaiting push. New local
commits and fetched incoming commits update that same comparison. Preserve explicit
upstream priority and do not silently create branch configuration. Pull resolves
the displayed comparison through the fetched remote listing, then uses the existing
review with its exact source and destination guards. Push retains its own reviewed
destination. Display metadata never authorizes writes.

### Direct CI build links

The existing graph CI badge is the natural navigation target for its exact build;
make a known pipeline or single-workflow badge a keyboard-accessible link rather
than adding another button or panel. Use the provider URL already associated with
the commit, through the validated native browser opener. Clicking does not select
or check out a different commit. Unknown/empty statuses have no invented link;
multiple workflow results retain the existing named context-menu choices.

### Standalone index conflicts (including Stash/Pop)

Unmerged index entries without a native merge/rebase session open the existing
conflict inspector and diff dock. They are listed under Conflicts only, separate
from ordinary staged/unstaged files. No new screen or navigation is needed.
Select a file, choose Current, Incoming or both per block, or edit the Result.
Review edited result previews the selected file; Apply resolution saves and
stages only that file after checking the live index, HEAD, configuration and
working bytes again. Current/Incoming come from actual index stages 2/3;
standalone incoming content is labelled as saved changes or an applied patch,
without inferring a stash origin that Git does not record.

Each resolution retains a private recovery copy of the original working file,
index and conflict stage blobs. Stashes are kept after a conflicted Pop and are
never automatically dropped when the final file is resolved. Once no unmerged
entries remain, return to normal Working changes to inspect staging and commit.
There is no synthetic merge commit, automatic retry, reset or abort of a stash.
Binary/deleted files use explicit whole-file choices; submodule conflicts require
separate inspection. Native operations started outside GitNova retain their
existing ownership restrictions.
A conflicted Apply/Pop opens that existing inspector automatically after the
snapshot refresh; resolving a file selects the next remaining conflict. The
working-row/status text reports the unresolved count rather than suggesting an
unknown merge session.

### Version tag inventory

Use the existing Create tag list for fresh repository-wide local tags and tags
on the selected publication remote. Graph history and automatic fetch do not
guarantee that remote-only tags exist locally. The existing list keeps search
and five-row pagination, labels each source, and blocks known duplicate names.
A remote selector and list refresh belong inside this list because version
availability depends on the publication destination; no separate tag screen is
needed. Inspection uses read-only ls-remote against the actual push endpoint,
never fetches or creates tags. Local-only mode remains available offline. A
failed or oversized inspection is an error, never a complete empty tag list.
Native create/push reviews still revalidate refs before writes.

### Tags in the graph

The creation inventory checks the selected push destination without fetching. The graph also decorates loaded commits with remote-only tags from the configured upstream remote, otherwise origin or the sole remote. A read-only background ls-remote uses the fetch URL and peels annotated tags to their commit IDs. Remote badges include the remote name. Tag icons show whether the exact tag object is published on the graph's fetch remote, absent there, different, or unverified. Matching local/remote tags share one badge. When a remote has a separate push URL, the graph still reports the fetch destination. These labels never become local refs or authorize tag writes. Requests are scoped to repository identity and remote URL, cached for at most 60 seconds within a 4 MiB weighted cache, and polling stops while hidden or busy. Failures keep the local graph usable and identify unavailable/cached remote evidence. No remote-only commit objects are downloaded just to decorate the graph. Manual Fetch or auto fetch still imports tags from the fetch destination. Distinct fetch/push URLs can therefore expose different tags. Fetch keeps existing tag objects unchanged and rejects a moved-name conflict. Compact rows keep the checked-out branch and newest version tag visible before additional branch badges; overflow remains listed in the tooltip and commit context. No new panel is required.

Conflict Result highlights reuse the existing editable result surface. Choosing
Current, Incoming or both marks the corresponding output lines in blue, amber
or green, respectively, and scrolls the result to that block. These are draft
annotations, never marker text written into the file. Manual edits track the
annotated range and mark changed resolved content as edited. Deletion choices
mark their output insertion point. Scroll synchronization moves only the
background layer; the editable textarea remains the sole text/selection surface.
Review and explicit Save/Stage remain required before any Git write.


## Undo and Redo of a local commit

The repository toolbar exposes Undo and Redo next to branch context. These act
on the current branch tip, independently of the selected historical row; a row
context action alone would obscure that distinction. The compact review reuses
the existing modal review styling and keeps the graph visible behind it.

Undo moves the attached branch to its first parent and retains the exact index
and working files, leaving the undone changes staged for editing. A root commit
can be undone to an unborn branch. A merge commit uses its first parent; Redo
restores the original commit object, including both parents and any signature.

Both actions require no active merge/rebase/cherry-pick/revert and complete
(non-shallow) history. Undo requires a clean checkout and staging, including no
untracked files; commit or stash existing work first. Cached remote branches or
tags containing the tip block Undo. Cached refs cannot prove publication never
happened: the review requires confirmation that the commit has not been shared.
No fetch, push, hooks, checkout filters or implicit stash is performed.

Redo is one-level, scoped to the checkout and branch. It is usable only at the
reviewed first parent (or unborn branch) with the original committed index tree
and no additional working changes. Editing, staging or moving the branch can
make Redo unavailable; changes are never discarded to make it work. Undoing a
new commit replaces the single Redo slot. Recovery refs retain earlier tips.
Refs are updated in a compare-and-swap Git transaction under the common
GitNova operation lock and native index lock; externally changed state invalidates
the review. As with other Git clients, arbitrary concurrent external ref writers
should be avoided. Outcomes are checked and uncertainty is reported without rollback.


### Responsive reads and graph restoration

Selection-only commit details and file patches use a latest-pending read lane.
A changed selection/repository aborts its UI subscription; at most one started
native read per lane finishes while the newest pending selection replaces older
pending work. This does not cancel writes, invalidate their previews or cache a
mutable result. Aborted hunk reads must not start a fallback file preview.

After refs change in a deeply scrolled graph, show the validated first page
before rebuilding the bounded range needed for its previous anchor. Restore the
anchor if the user leaves it alone; stop restoration if the user selects or
navigates the graph. Keep mutation controls guarded until repository refresh
completes. Local foreground commands retain access to one of the existing two
native worker slots while background CI/host reads wait on their own gate.


## Publishing work inside submodules

The existing Push action remains visible on detached checkouts with a commit.
It opens the existing create-branch preview at that commit, explaining why a
branch is needed to publish saved work. Creating the branch and publishing it
remain separate confirmations. No existing branch is moved implicitly.

Parent pushes retain native Git's submodule publication check. When a child
commit has not been published, the existing Push context offers initialized
submodules to open in the graph. A separate dashboard cannot improve this
recovery: selecting the child uses the existing related-repository navigation,
then the same branch and Push controls. No recursive push is performed. Return
to the parent and obtain a fresh Push review after publishing child commits.

An HTTP redirect during authenticated Git transport is reported separately from
an authentication failure. Check the exact HTTPS clone URL supplied by the host
(including `.git` where required); changing a remote remains explicit. GitNova
does not follow redirects or rewrite remote URLs automatically, so credentials
remain scoped to the reviewed repository.


## Change an existing repository endpoint

Click the existing remote label in the footer to open its scoped endpoint dialog.
The initial selection follows the current branch remote, otherwise origin or the
first configured remote; the selector can reach other configured remotes. Show
raw configured fetch/push URLs and preserve URL order (up to eight per list).
Use fetch URL for push explicitly removes separate pushurl entries.

Review shows old/new URL lists for the named remote before a separate Save. Only
that remote's local URLs change, shared with its linked worktrees; keep refspecs,
branch/upstream selection, refs, staged data, working files and other remotes.
The action performs no fetch/push or hosted repository creation. Cached remote
refs still describe previous observations until a later Fetch. Scheduled auto
fetch pauses while the dialog is open and obeys the normal post-write interval.

Snapshot-bound review, the shared operation guard, native config.lock and a
retained original config protect publication. External changes require reloading
current URLs and a new review. Show failures honestly and expose the backup in
Recent activity & recovery. Config endpoints inherited through includes, global
or worktree config require Git; do not silently append local overrides. Git URL
rewrites remain effective; host credentials/connections are managed separately
in Settings and are not migrated or copied by endpoint changes.


## Resolve redirects and historical submodule publication checks

Fetch/Pull/Push redirect errors link directly to the existing endpoint dialog,
scoped to the attempted repository and remote. Copy the host's exact clone URL
(including .git when required), review old/new URLs and save explicitly. Saving
invalidates the old review but never follows a redirect, sends credentials to a
redirect target or retries the failed operation. Retry remains a separate action.

Before confirming a parent Push, inspect historical gitlink changes across the
reviewed outgoing range, including intermediate commits. Evidence is offline and
bounded to the latest 500 commits, 64 distinct path/OID pairs and 8 MiB raw history.
It names the child path, exact required SHA, referencing parent SHA and current
child checkout. Missing cached remote reachability is not proof of absence on a
live server. If already published elsewhere, fetch within that child checkout
and explicitly recheck. Missing/unavailable checkouts or incomplete inspection
remain Unknown and retain native Git's final check. Known local missing evidence
disables the UI's confirmation until rechecked; native writes retain their own
validation and never recursively publish child commits.

Review branch at required commit opens the existing child commit inspector and
branch review at that exact OID, including a dangling/orphan historical object
not reachable from the normal graph roots. No ref or checkout changes during
navigation. Branch creation/opening and the subsequent child Push require their
existing explicit confirmations. Do not substitute current HEAD or move an
existing branch to hide a historical gitlink dependency. Return through the
repository picker and recheck the parent Push after publishing.


## Returning from child publication to the parent Push

When Push identifies a required child commit, opening that child keeps a temporary
return action in the existing header. Return restores the parent branch, remote,
destination and upload/upstream options. It discards the old confirmation token:
the user checks the live destination and confirms a new Push. If the parent source
branch moved, return selects the parent and explains why a fresh Push is needed.
No child or parent publication happens during navigation. The return context is
in memory for the current flow, not a repository preference.

## Saved file with unavailable refreshed status

A successful working-file write clears the editor draft and reports that the file
was saved, even if the following repository refresh fails. Retry refresh repeats
reads only. It must not resubmit the original content or overwrite an external edit
made after the save. An actual save failure keeps the draft and its stale-preview
recovery flow.

## Remote endpoint count and bounded publication evidence

The endpoint dialog preserves existing multiple URLs for inspection, but requires
an explicit selection of one fetch URL and at most one separate push URL before
review. This matches GitNova Push's single-destination contract.

Child publication diagnostics batch immutable object queries and cached-ref
reachability per child. Evidence remains offline and bounded. A missing object,
changed refs, failed inspection, or exhausted traversal budget is shown as unknown,
not as verified publication or an instruction to create a branch. A fresh reviewed
Push still checks the live parent destination and retains Git's submodule guard.


## CI actions for the current HEAD

The header bell counts outstanding manual/blocked GitLab actions for the active
repository's HEAD and checked-out branch. It is an action list, not an unread
history: reading it does not clear the count. Latest matching pipeline evidence
replaces older runs; switching HEAD/branch/repository or connection scope resets
the list. Scrolling the graph or selecting another historical commit does not.

Show repository, branch, pipeline, job/stage, required/optional/unknown evidence,
last checked time and partial/cached/unavailable status. A missing allow_failure
field does not imply required approval. Only fresh observed status can resolve
an observed job; incomplete job pages retain unseen prior jobs as cached evidence.
Open commit reuses read-only graph navigation, and Open pipeline reuses the
validated provider link. All provider execution/approval remains on GitLab.
Poll at most once per minute while visible and not blocked by an application
operation; explicit refresh remains serialized and bounded. Stop on hide/unmount
and invalidate stale in-flight results on scope/config changes. Scope is current
HEAD only, not a workspace watcher or closed-app notification service.

## Rename a workspace

In the workspace picker, use Rename workspace beside the selected workspace.
Edit its local display name, then Save workspace name or Cancel. Enter saves;
Escape cancels the edit first. The workspace identity and selected repository are
preserved, and only a successful durable catalog write updates the name. Blank or
more than 80 Unicode scalar values are rejected; surrounding whitespace is trimmed.
A save failure keeps the draft with an inline error for retry. A single bounded,
workspace-scoped draft survives closing the picker to change the application
language in Settings. This edit does not rename a repository folder or Git ref.

## Authors beside committed diff lines

Select a commit/file, then enable Line authors beside the diff layout controls.
Each available annotation shows the line's last author and relative authored time.
Hover, click or keyboard-activate it for subject, exact authored date, commit ID,
original filename/line and the revision being inspected. Escape dismisses details;
scrolling or changing selection removes the old tooltip. The view toggle is kept
with the existing diff layout preferences, and starts disabled.

Before reads the selected commit's first parent; After reads the selected commit.
Unified removed lines use Before; added/context lines use After. Root and deleted
files read only the side with content. Mutable working, stash and merge previews
keep their existing behavior and do not fabricate commit authorship for edits.
Native blame follows rename heuristics; copied/moved-line detection is not enabled.
The current bounded reader supports regular UTF-8 files up to 1 MiB, losslessly
represented filenames, and lines up to 1,000,000. Ignore-revs configuration and
unavailable/partial/shallow evidence are reported. A retry is explicit.

The Releases inspector owns image mapping for its selected repository. Header
Settings defines the environment columns and their order across repositories on
this device. Hiding an environment preserves its repository overlay.

The Releases table searches workspace repository names locally and pages the results. Ordinary browsing reads visible repositories on demand.

Each configured environment shows the Git committer time of the latest commit affecting files read to render its overlay at the selected revision. Shared base and patch edits count. This date describes configuration history. Deployment evidence carries its own timestamp.

Releases shows ten repositories per page. Select a row and choose **Open repository in History** to open the application repository for that row in GitNova.

Fetch workspace in Releases fetches across all pages using the configured deploy source per row. Shared repository/remote pairs are fetched once. Rows without a tracking reference use origin or a sole remote. Local branch mappings continue to follow their local branch. The graph fetch controls operate on one checkout.

The workspace Releases header includes a monthly release calendar because a single repository graph cannot group cross-repository observations by day. Search applies across pages. Configuration changes use overlay history dates. Deployment evidence uses completed production deployments and separately labelled manual confirmations. Each cell shows a filtered event count on a fixed heat scale. Selecting a day lists its versions and distinct repository count. Activity and environment filters apply across the workspace. The device retains the most recent 200 observed events per workspace repository. Successful image snapshots are reused on entry with matching membership, mapping and environment settings. Fetch updates affected snapshots and Refresh rereads local inputs.

### Project members

Access belongs to the selected hosted repository. Open Project members from the repository picker. A focused dialog gives the roster room for search and pagination while preserving the graph selection. All members shows effective access, including group grants. Direct members shows project assignments.

Use the same dialog for GitHub collaborators and GitLab members. Review the hosting origin, project, recipient and provider role before sending one invitation.

## Delete multiple branches

The existing branch picker chooses Local or Remotes. Its rows already switch
branches on click, so a separate selection action opens a modal review in
that scope. The modal keeps the repository, selected tips, remote destinations
and recovery refs visible and prevents navigation during sequential writes.
One confirmation covers only the ready rows. Show progress and individual
results, including blocked or uncertain outcomes, before dismissal.
