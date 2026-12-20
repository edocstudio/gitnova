export const faqEntries = [
  {"group": "Start here", "question": "How do I use a personal access token (PAT) or SSH?", "answer": "For HTTPS, open Settings → Connections, add a GitHub or GitLab host and select Connect with token. For SSH, register your public key with the host and paste the SSH URL in Clone or Edit remote endpoint. Keep any custom port. Check SSH agent lists the number of loaded keys locally. Browsing hosted projects, PRs and CI still needs an API account."},
  {"group":"Everyday Git","question":"How do Undo and Redo work?","answer":"Undo beside the current branch moves its latest unpublished commit back to its first parent, keeping the committed files staged for editing. Commit or stash existing work first. Redo restores the original commit only while files, staging and branch history still match the Undo result. A merge uses its first parent; the first commit can be undone to an unborn branch. Remote/tag references block Undo, but cached refs cannot detect pushes not fetched yet: confirm the commit has not been shared. Recovery refs retain the original commit. This is one-level commit Redo, not an undo history for every Git operation."},

  {
    "group": "Start here",
    "question": "How do I make my first commit?",
    "answer": "Open Working changes, select a file to inspect its diff, then Stage file or Stage all changes. Enter a summary, review the staged files and confirm the commit. Only staged content enters the commit; committing does not publish it. Push publishes to a remote."
  },
  {
    "group": "Start here",
    "question": "What are a workspace, repository and worktree?",
    "answer": "A workspace groups projects for quick switching; it is not a Git submodule. A repository stores Git history. A worktree is a checkout with its own files, HEAD and staging area; linked worktrees share repository history. Switch repositories from the workspace picker; search and pagination help with long lists."
  },
  {"group": "Everyday Git", "question": "How do I open a terminal in the current repository?", "answer": "Select Terminal beside Pull/Push to start a shell in the current repository or worktree folder. Hide keeps the session running; End session closes it after confirmation. Sessions stay separate when switching repositories, with at most four open. Commands use normal shell/Git settings, outside GitNova previews and connection commit identities. Auto fetch pauses while sessions are open. Refresh to inspect external changes. Scrollback is bounded and GitNova does not save transcripts; your shell may keep its usual history."},
  {
    "group": "Everyday Git",
    "question": "Why can the commit author differ from my connected account?",
    "answer": "A connection authenticates Git, PR/MR and CI requests; commit authorship comes from Git configuration unless you explicitly save a Commit identity in Settings → Connections. Enter the name and a verified email or GitHub noreply address for that host. GitNova matches origin, or the only remote, without editing Git config files. Review the Committer line before confirming. Amend, cherry-pick and rebase retain original authors. Changing this setting affects future operations, not commits already published."
  },
  {
    "group": "Everyday Git",
    "question": "What does the graph show?",
    "answer": "Each node is a commit; lines connect it to its parents. Branch and tag labels point to commits. HEAD marks your current checkout. A merge commit has multiple parents; a fast-forward moves a branch label without adding a merge node. Select a row to inspect its files and diff. Right-click a commit for available actions."
  },
  {
    "group": "Everyday Git",
    "question": "How do I switch branches or open a remote branch?",
    "answer": "Use the branch picker, or double-click a graph node or branch label to enter checkout review. Inspect the destination before confirming. Opening a remote branch can create a local tracking branch. Switching the parent repository does not silently update submodule checkouts."
  },
  {
    "group": "Everyday Git",
    "question": "How are Stage, Unstage and Discard different?",
    "answer": "Stage copies the selected changes into the next commit’s staging area. Unstage removes them from that area while keeping working files. Discard restores the reviewed scope and can remove new files. Review its exact scope before confirming; recovery information is shown after supported operations."
  },
  {
    "group": "Everyday Git",
    "question": "Can I stage just part of a file?",
    "answer": "Select a regular text file in Working changes. Stage hunk or Unstage hunk changes only the selected block in the index; working files stay intact. Text additions and deletions are supported, including before the first commit. Binary, mode-changing, non-UTF-8 or truncated patches require file staging. New files needing text, line-ending or encoding conversion also use native whole-file staging. Stale previews are refused."
  },
  {
    "group": "Everyday Git",
    "question": "What do Fetch, Pull, Push and Refresh do?",
    "answer": "Fetch downloads remote history without merging into your local branch. Pull fetches and integrates into the current branch using the reviewed method. Push publishes selected local history. Refresh rereads local Git state; it does not replace Fetch. On macOS, HTTPS actions use a matching saved GitNova host account when available, otherwise configured Git credentials. SSH uses your existing agent."
  },
  {
    "group": "Everyday Git",
    "question": "What do the up and down counts mean?",
    "answer": "↑ counts local commits missing from the tracked remote branch; ↓ counts remote commits missing locally. Both can be nonzero when histories diverge. These counts describe the last fetched remote state, not live server state. Fetch before deciding how to integrate."
  },
  {
    "group": "History and recovery",
    "question": "How do Stash, Apply and Pop work?",
    "answer": "Stash saves unfinished work. Apply restores it onto the currently checked-out branch and keeps the stash. Pop restores it there and removes the stash only after success. You can stash on main, switch to develop, then pop onto develop. Conflicts keep the stash. Finish an active Git operation before restoring another stash."
  },
  {
    "group": "History and recovery",
    "question": "How do Merge and Fast-forward differ?",
    "answer": "Merge combines histories into the current branch. Create merge commit retains both tips as parents, making the junction visible. Fast-forward is available when the current tip is an ancestor of the incoming tip; it only advances the branch. Optional source deletion removes only the eligible local source branch after a verified successful merge."
  },
  {
    "group": "History and recovery",
    "question": "What is Cherry-pick? Why choose a parent?",
    "answer": "Cherry-pick applies one commit’s changes onto your current branch as a new commit. A merge commit has multiple parents, so choose the baseline used to calculate those changes. Parent 1 is usually the destination branch before the merge; compare the preview before selecting it. Parent 2 produces a different delta."
  },
  {
    "group": "History and recovery",
    "question": "What is Rebase?",
    "answer": "Rebase replays up to 100 commits onto a reviewed target and changes their IDs. Customize a linear replay with Pick, Drop, Fixup and reorder; Fixup keeps the earlier Pick’s message and author. Root replay, cousin branch points and clean merges with up to eight ordered parents are supported. Merge resolutions may need reapplication. Shallow history, submodule-changing replay and predicted octopus conflicts remain refused. Conflicts use Working changes followed by reviewed Continue, empty Skip or Abort. Original tips remain recoverable; no force push occurs. Interactive editing currently requires Unix."
  },
  {
    "group": "History and recovery",
    "question": "What are Amend and Revert?",
    "answer": "Amend replaces the last commit using the reviewed message and staged content; its ID changes. It does not combine arbitrary older commits. Revert creates a new commit undoing a selected commit’s changes. Prefer a new revert when preserving shared history matters."
  },
  {
    "group": "History and recovery",
    "question": "How do I resolve a conflict?",
    "answer": "Open Working changes and select a conflict. In the diff dock, tick Current, Incoming or both for each block; the full Result draft appears below. Both keeps Current before Incoming. Revisit or clear choices before review, or use Edit result to type a custom resolution. Nothing is saved or staged until Review edited result and Apply resolution. Whole-file choices are separate. Continue or commit only after every conflict is resolved. Current/Incoming refer to the shown operation, especially during rebase. Binary and submodule conflicts need their dedicated choices."
  },
  {"group": "Multiple repositories", "question": "How do I update a submodule to a newer version?", "answer": "Open and fetch the child repository first when you need current remote data. In the parent graph, choose the submodule’s Manage action, then Review newer version. Check the cached remote branch, exact target commit and changed paths before confirming. Only a clean, provable forward update is allowed here. The child checkout becomes detached; parent staging and nested checkouts stay unchanged. Stage the parent pointer separately if you want to record that version. Restore recorded instead returns to the parent index revision."},
  {
    "group": "Multiple repositories",
    "question": "What is a submodule?",
    "answer": "A submodule is a separate Git repository referenced by a recorded commit in its parent. Each parent branch can record a different commit. Recorded, staged and checked-out commits can differ. Dirty means files inside changed; Commit changed means the checkout differs from the recorded pointer. Detached HEAD is normal when checking out a recorded submodule commit."
  },
  {"group": "Multiple repositories", "question": "How do I continue with just a .gitmodules file?", "answer": "Open History → Submodules. Use Review download… to check the source and Download submodule to check out its default branch. If the checkout already exists, start at Stage registration…. Review the commit, confirm staging and commit the parent in Working changes. If the file has several new declarations, stage .gitmodules separately first. Initialize… uses a commit already recorded by the parent."},
  {
    "group": "Multiple repositories",
    "question": "Should I restore a submodule or stage its pointer?",
    "answer": "Use the Submodules row for the selected branch and Manage to inspect it. Open the child graph to handle its files. Restore recorded returns its checkout to the parent’s recorded commit; stage its pointer to record the checked-out commit. Review dirty files and unpushed commits first. Sync URLs copies the reviewed .gitmodules URL to the selected initialized child’s local configuration; it does not fetch, change files or update its commit. Relative URLs are resolved against the parent branch’s configured remote for supported standard URL shapes; review the resolved destination before confirming."
  },
  {
    "group": "Multiple repositories",
    "question": "How do I add or remove a submodule?",
    "answer": "Use Add submodule in the branch Submodules group. Review the repository source and relative folder, then add it. A new folder downloads the source default branch; an existing independent checkout keeps its commit and branch. Review the staged .gitmodules and gitlink before committing. Manage offers Remove registration, which stages removal while retaining child files, local history and Git metadata on disk. Open the immediate parent repository to manage a nested registration. Existing .gitmodules edits or overlapping registrations require investigation first. For pending additions/removals, select the gitlink or .gitmodules in Working changes and use Stage/Unstage registration to change the manifest and pointer together; child files stay intact."
  },
  {
    "group": "Multiple repositories",
    "question": "When should I use a linked worktree?",
    "answer": "Use a linked worktree to keep another checkout of the same repository, for example to review a release while keeping feature work open. Open or create one from the graph context. In Related repositories, Worktree metadata offers reviewed Lock, Unlock and Repair for an existing linked checkout. Lock protects against pruning; Unlock removes that protection. Repair fixes metadata without deleting files or moving branches. Dirty worktrees are not removed automatically. If you moved a linked folder outside the app, select its missing entry, enter the existing moved folder and review Reattach moved worktree. Original metadata must identify the same repository. Files, staging, branch and workspace identity are preserved; unrelated folders are never adopted. An unlocked missing prunable checkout also offers reviewed Prune metadata, with a metadata archive and retained branch. It never deletes an existing checkout; reconnect moved or offline disks before choosing prune."
  },
  {
    "group": "Sharing and connections",
    "question": "How do I clone or publish a new repository?",
    "answer": "Clone from the workspace picker into a new folder. To publish local work, commit first and use Push. If no remote exists, Add remote lets you use an existing repository URL or create an empty GitHub/GitLab repository using a global Connection. Repository creation, local remote setup and Push are separate reviewed steps. Choose visibility carefully."
  },
  {
    "group": "Sharing and connections",
    "question": "How do I create and push a version tag?",
    "answer": "Right-click the desired commit and choose Create tag. Review the name and exact commit. A local tag is not published by a normal branch push; use the tag’s Push action and review the destination. Existing remote tags are not silently overwritten."
  },
  {
    "group": "Sharing and connections",
    "question": "How do I open a pull request or merge request?",
    "answer": "Use the branch’s request action and verify the source → target direction. Publish the source branch first. GitHub calls it a pull request; GitLab calls it a merge request. The host connection needs the relevant API permissions. Creating a request does not itself merge the branches."
  },
  {
    "group": "Sharing and connections",
    "question": "What does Copy commit link copy?",
    "answer": "It copies the selected commit’s full remote web URL. GitNova uses the current branch’s fetch upstream, then origin, then a sole configured remote. Global Connections identify private Git hosts. No token is needed just to form a link. A local-only commit may not open for teammates until pushed; a link does not grant access."
  },
  {
    "group": "Sharing and connections",
    "question": "Where do I configure accounts and CI?",
    "answer": "Open Settings → Connections. Host accounts apply globally to matching Git hosts, not one repository. CI status appears between Commit message and Author when configured and available. GitLab pipelines and configured Jenkins evidence are read from their services, not from local Git alone. On macOS, the saved GitHub/GitLab host account can also authenticate HTTPS Git operations; tokens stay in Keychain and pass to Git through a process-local helper. Existing Git credentials are a fallback when no app account exists. SSH uses your agent. Git permissions still depend on the token."
  },
  {
    "group": "History and recovery",
    "question": "What if an operation fails or stays pending?",
    "answer": "Open Working changes to inspect a pending merge, cherry-pick, revert or GitNova-started rebase. Resolve conflicts, then review commit/Continue or Abort. An uncertain interrupted journal needs inspection; the app never retries automatically. Handle an externally started rebase with Git outside the app. Zero changed files does not mean no operation is pending. Recent activity and recovery show retained references or backup locations; review them before recovery. For a leftover GitNova lock, open Recent activity & recovery → Recover stale lock… and review Archive stale lock. macOS verifies ownership again; live processes and native Git operations block recovery. Only the original lock is archived; journals and working content stay intact."
  },
  {
    "group": "Everyday Git",
    "question": "How do I investigate a file or code change?",
    "answer": "Open Search commits and choose File / code history. Enter a literal repository-relative path, a literal code phrase, or both; choose the repository scope and Search. Code search finds changes in the phrase occurrence count, not every edit to lines containing it. It considers at most 2,000 recent local commits per location and shows up to 100 results; merge changes compare with the first parent and renames are not followed. Select a result to open its graph and historical diff without checkout. Shallow or bounded coverage is labelled. Follow file renames is a separate mode for one regular file at an exact local revision; results carry the historical filename. Compare branches also reports changed gitlink dependencies, including forward, rollback or diverged ancestry for registered children. Missing identity or objects stays unknown; cached remote evidence is not a production-readiness verdict."
  },
  {
    "group": "Multiple repositories",
    "question": "Can I compare release branches across repositories?",
    "answer": "In Search commits, choose Compare branches across repositories and select the current, selected or entire-workspace scope. Enter Source and Target branch names, then Search. Evidence lists source-only and target-only commits, exact tip IDs and changed-file counts for each location. Missing refs, shallow history and limits remain explicit. Cached remote refs are not fetched automatically by this comparison. This is committed Git evidence; it does not certify CI, dependency compatibility or release readiness."
  },
{
  "group": "Everyday Git",
  "question": "How do I inspect who last changed a committed line?",
  "answer": "Open Search commits, choose Line attribution (blame), enter the exact file path and local revision, then choose up to 200 lines in the current repository. Select a line to open its original commit and historical filename without checkout. Files must be regular UTF-8 text up to 1 MiB. Working edits are excluded. Rename attribution follows native Git heuristics; copied-line detection is not enabled. Configured blame ignore files require manual Git inspection. Shallow history remains incomplete."
}
] as const;
