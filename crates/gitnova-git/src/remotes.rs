//! Selected-remote fetch and reviewed, nonrecursive fast-forward integration.
use crate::{
    working::{run_fetch_with_refspecs, run_write},
    BranchReader, GitCli, RepositoryReader, StatusReader,
};
use gitnova_domain::*;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    ffi::{OsStr, OsString},
    path::Path,
};

pub trait RemoteReader {
    fn remote_branches(&self, path: &Path) -> Result<RemoteBranches>;
    fn preview_remote_switch(
        &self,
        path: &Path,
        remote: &str,
        branch: &str,
    ) -> Result<RemoteSwitchPreview>;
}
pub trait RemoteWriter {
    fn fetch_remote(&self, path: &Path, remote: &str, branch: Option<&str>) -> Result<()>;
    fn switch_remote_branch(
        &self,
        path: &Path,
        remote: &str,
        branch: &str,
        token: &str,
    ) -> Result<()>;
}
impl GitCli {
    /// Fetch remote branches and tags, with a noninteractive budget.
    pub fn fetch_remote_background(&self, path: &Path, remote: &str) -> Result<()> {
        self.fetch_remote_impl(path, remote, None, true)
    }
    fn fetch_remote_impl(
        &self,
        path: &Path,
        remote: &str,
        branch: Option<&str>,
        background: bool,
    ) -> Result<()> {
        self.validate_remote_selection(path, remote, branch)?;
        let mut config = if branch.is_none() {
            Some(self.config_snapshot(path)?)
        } else {
            None
        };
        let selection = branch.unwrap_or("*");
        let mut refspecs = format!("+refs/heads/{selection}:refs/remotes/{remote}/{selection}\n");
        if self.case_insensitive_refs(path)? {
            let prefix = format!("refs/remotes/{remote}/");
            let existing = self.text(path, &["for-each-ref", "--format=%(refname)", &prefix])?;
            let mut owners = HashMap::new();
            for name in existing
                .lines()
                .filter_map(|line| line.strip_prefix(&prefix))
            {
                owners.insert(name.to_lowercase(), name.to_owned());
            }
            // Keep the existing spelling. For a new pair use a deterministic
            // order so the two names never share a lock in one transaction.
            let mut names = match branch {
                Some(name) => vec![name.to_owned()],
                None => self.advertised_heads(path, remote, background)?,
            };
            names.sort_unstable();
            // A second advertisement is needed only for possible deletions.
            if owners
                .values()
                .all(|name| name == "HEAD" || names.binary_search(name).is_ok())
            {
                config = None;
            }
            for name in names {
                let owner = owners
                    .entry(name.to_lowercase())
                    .or_insert_with(|| name.clone());
                if *owner != name {
                    if branch.is_some() {
                        return Err(AppError::new("remote_branch", format!("Cannot fetch {remote}/{name}. It shares a ref path with {remote}/{owner} on this filesystem. Rename one branch on the remote.")));
                    }
                    refspecs.push_str(&format!("^refs/heads/{name}\n"));
                }
            }
        }
        // Explicit tag mapping plus negative refspecs imports only names that do
        // not exist locally. A differing remote tag must not block branch fetch,
        // and local tag ownership is preserved regardless of remote tagOpt.
        // Feed refspecs through stdin to avoid OS argument limits on large repos.
        let local_tags = self.text(path, &["for-each-ref", "--format=%(refname)", "refs/tags/"])?;
        refspecs.push_str("refs/tags/*:refs/tags/*\n");
        for name in local_tags.lines() {
            refspecs.push('^');
            refspecs.push_str(name);
            refspecs.push('\n');
        }
        let mut args: Vec<OsString> = [
            "-c",
            "protocol.allow=never",
            "-c",
            "protocol.file.allow=always",
            "-c",
            "protocol.https.allow=always",
            "-c",
            "protocol.http.allow=always",
            "-c",
            "protocol.ssh.allow=always",
            "-c",
            "protocol.git.allow=always",
            "-c",
            "submodule.recurse=false",
            "fetch",
            // A concurrent new local tag still fails safely rather than being
            // overwritten; atomic updates preserve the previous branch snapshot.
            "--no-tags",
            "--atomic",
            "--stdin",
            "--no-prune",
            "--no-prune-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--no-auto-maintenance",
            "--no-write-commit-graph",
            "--refmap=",
            "--",
            remote,
        ]
        .iter()
        .map(OsString::from)
        .collect();
        if background {
            args.splice(
                0..0,
                [
                    OsString::from("-c"),
                    OsString::from("gitnova.backgroundFetch=true"),
                ],
            );
        }
        run_fetch_with_refspecs(path, &args, refspecs.as_bytes())?;
        if let Some(config) = config {
            self.prune_missing_remote_branches(path, remote, background, &config)?;
        }
        Ok(())
    }

    fn advertised_heads(&self, path: &Path, remote: &str, background: bool) -> Result<Vec<String>> {
        // Keep tags outside prune scope even during a concurrent local tag
        // creation. Fetch's explicit tag refspec makes native --prune unsafe.
        let mut args = vec!["ls-remote", "--refs", "--heads", "--", remote];
        if background {
            args.splice(0..0, ["-c", "gitnova.backgroundFetch=true"]);
        }
        let output = self.execute_transport(
            path,
            &args.iter().map(OsStr::new).collect::<Vec<_>>(),
            4 * 1024 * 1024,
            false,
            "file:http:https:ssh:git",
        )?;
        let response = String::from_utf8(output.bytes)
            .map_err(|_| AppError::new("git_parse", "Invalid remote branch response."))?;
        let mut live = Vec::new();
        for line in response.lines() {
            let (oid, name) = line
                .split_once('\t')
                .and_then(|(oid, name)| Some((oid, name.strip_prefix("refs/heads/")?)))
                .ok_or_else(|| AppError::new("git_parse", "Invalid remote branch response."))?;
            crate::validate_oid(oid)?;
            live.push(name.to_owned());
        }
        Ok(live)
    }

    // Git locks loose refs by path. Probe the common Git directory itself,
    // since a linked worktree can reside on a different volume.
    fn case_insensitive_refs(&self, path: &Path) -> Result<bool> {
        let common = self.discover(path)?.common_dir;
        Ok(common.join("head").try_exists()? && !common.join("reftable").is_dir())
    }

    fn prune_missing_remote_branches(
        &self,
        path: &Path,
        remote: &str,
        background: bool,
        config: &[u8],
    ) -> Result<()> {
        let mapping = self.optional_text(
            path,
            &["config", "--get-all", &format!("remote.{remote}.fetch")],
        )?;
        let standard = format!("refs/heads/*:refs/remotes/{remote}/*");
        if mapping.as_deref().map(|s| s.trim_start_matches('+')) != Some(standard.as_str())
            || self.config_snapshot(path)? != config
        {
            return Ok(());
        }

        // Use the same ownership rules as the branch picker, including remote
        // names containing '/' and symbolic refs such as origin/HEAD.
        let candidates = self
            .remote_branches(path)?
            .branches
            .into_iter()
            .filter(|branch| branch.remote == remote && branch.name != "HEAD")
            .collect::<Vec<_>>();
        if candidates.is_empty() {
            return Ok(());
        }

        let live: HashSet<_> = self
            .advertised_heads(path, remote, background)?
            .into_iter()
            .collect();
        if self.config_snapshot(path)? != config {
            return Ok(());
        }

        let mut commands = String::new();
        for branch in candidates {
            if !live.contains(branch.name.as_str()) {
                use std::fmt::Write as _;
                let _ = writeln!(
                    commands,
                    "delete refs/remotes/{remote}/{} {}",
                    branch.name, branch.oid
                );
            }
        }
        if !commands.is_empty() {
            crate::working::run_fetch_prune_transaction(
                path,
                &format!("start\n{commands}prepare\ncommit\n"),
            )?;
        }
        Ok(())
    }

    /// Read the fetch destination without requiring a historical commit to be a branch tip.
    pub fn pipeline_remote(&self, path: &Path, remote: &str, oid: &str) -> Result<String> {
        self.validate_remote_selection(path, remote, None)?;
        crate::validate_oid(oid)?;
        if self.text(path, &["cat-file", "-t", oid])?.trim() != "commit" {
            return Err(AppError::new(
                "hosting",
                "Choose a commit object for CI or sharing.",
            ));
        }
        Ok(self
            .text(path, &["remote", "get-url", remote])?
            .trim()
            .to_owned())
    }
    fn remote_config_snapshot(&self, path: &Path) -> Result<Vec<u8>> {
        match self.read(
            path,
            &[
                OsStr::new("config"),
                OsStr::new("--null"),
                OsStr::new("--get-regexp"),
                OsStr::new(r"^(remote|branch)\."),
            ],
            1024 * 1024,
        ) {
            Ok(out) => Ok(out.bytes),
            Err(e) if e.code == "git_exit_1" => Ok(vec![]),
            Err(e) => Err(e),
        }
    }
    fn validate_remote_selection(
        &self,
        path: &Path,
        remote: &str,
        branch: Option<&str>,
    ) -> Result<()> {
        let configured = self.text(path, &["remote"])?;
        if remote.starts_with('-') || !configured.lines().any(|name| name == remote) {
            return Err(AppError::new(
                "remote",
                "Choose a configured remote from this repository.",
            ));
        }
        if let Some(branch) = branch {
            if branch.starts_with('-') || branch == "HEAD" {
                return Err(AppError::new(
                    "branch",
                    "This remote branch cannot be used as a local branch name.",
                ));
            }
            self.text(path, &["check-ref-format", &format!("refs/heads/{branch}")])?;
        }
        Ok(())
    }
    fn upstream(&self, path: &Path, branch: &str) -> Result<String> {
        Ok(self
            .text(
                path,
                &[
                    "for-each-ref",
                    "--format=%(upstream)",
                    &format!("refs/heads/{branch}"),
                ],
            )?
            .trim_end()
            .to_owned())
    }
}
impl RemoteReader for GitCli {
    fn remote_branches(&self, path: &Path) -> Result<RemoteBranches> {
        let mut remotes: Vec<_> = self
            .text(path, &["remote"])?
            .lines()
            .map(str::to_owned)
            .collect();
        // A remote's name may itself contain '/'. Match the longest configured prefix.
        remotes.sort_by_key(|name| std::cmp::Reverse(name.len()));
        let raw = self
            .read(
                path,
                &[
                    OsStr::new("for-each-ref"),
                    OsStr::new("--format=%(refname)%00%(objectname)%00%(symref)%00"),
                    OsStr::new("refs/remotes/"),
                ],
                4 * 1024 * 1024,
            )?
            .bytes;
        let mut branches = vec![];
        let mut fields = raw.split(|byte| *byte == 0);
        while let Some(name) = fields.next() {
            let name = name.strip_prefix(b"\n").unwrap_or(name);
            if name.is_empty() {
                continue;
            }
            let oid = fields
                .next()
                .ok_or_else(|| AppError::new("git_parse", "Missing remote OID"))?;
            let symbolic = fields
                .next()
                .ok_or_else(|| AppError::new("git_parse", "Missing remote ref kind"))?;
            if !symbolic.is_empty() {
                continue;
            }
            let name = std::str::from_utf8(name)
                .map_err(|_| AppError::new("encoding", "Remote ref is not UTF-8"))?;
            let Some(name) = name.strip_prefix("refs/remotes/") else {
                continue;
            };
            let Some(remote) = remotes
                .iter()
                .find(|remote| name.starts_with(&format!("{remote}/")))
            else {
                continue;
            };
            let branch = &name[remote.len() + 1..];
            let oid = std::str::from_utf8(oid)
                .map_err(|_| AppError::new("encoding", "Remote OID is not UTF-8"))?
                .to_owned();
            crate::validate_oid(&oid)?;
            branches.push(RemoteBranch {
                remote: remote.clone(),
                name: branch.into(),
                oid,
            });
        }
        remotes.sort();
        branches.sort_by(|a, b| (&a.remote, &a.name).cmp(&(&b.remote, &b.name)));
        // Configuration-only, bounded and credential-free display metadata.
        let mut urls = std::collections::BTreeMap::<String, Vec<String>>::new();
        if !remotes.is_empty() {
            for record in self.remote_config_snapshot(path)?.split(|b| *b == 0) {
                let Some(separator) = record.iter().position(|b| *b == b'\n') else {
                    continue;
                };
                let (key, value) = (&record[..separator], &record[separator + 1..]);
                let (Ok(key), Ok(value)) = (std::str::from_utf8(key), std::str::from_utf8(value))
                else {
                    continue;
                };
                for name in &remotes {
                    if key == format!("remote.{name}.url") {
                        if let Ok(safe) = crate::clone::validate_clone_source(value) {
                            urls.entry(name.clone()).or_default().push(safe);
                        }
                    }
                }
            }
        }
        Ok(RemoteBranches {
            urls,
            remotes,
            branches,
        })
    }
    fn preview_remote_switch(
        &self,
        path: &Path,
        remote: &str,
        branch: &str,
    ) -> Result<RemoteSwitchPreview> {
        self.preview_remote_target(path, remote, branch, branch)
    }
}
impl GitCli {
    fn preview_remote_target(
        &self,
        path: &Path,
        remote: &str,
        branch: &str,
        local_branch: &str,
    ) -> Result<RemoteSwitchPreview> {
        self.validate_remote_selection(path, remote, Some(branch))?;
        let config = self.remote_config_snapshot(path)?;
        let listing = self.remote_branches(path)?;
        let remote_branch = listing
            .branches
            .iter()
            .find(|b| b.remote == remote && b.name == branch)
            .ok_or_else(|| {
                AppError::new(
                    "remote_branch",
                    "Fetch this remote to discover its branches first.",
                )
            })?;
        let local = self
            .local_branches(path)?
            .into_iter()
            .find(|b| b.name == local_branch);
        let create = local.is_none();
        let (ahead, behind) = if let Some(local) = &local {
            let counts = self.text(
                path,
                &[
                    "rev-list",
                    "--left-right",
                    "--count",
                    &format!("{}...{}", local.oid, remote_branch.oid),
                    "--",
                ],
            )?;
            let counts = counts
                .split_whitespace()
                .map(str::parse::<usize>)
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(|_| AppError::new("git_parse", "Invalid ahead/behind counts"))?;
            if counts.len() != 2 {
                return Err(AppError::new("git_parse", "Missing ahead/behind counts"));
            }
            (counts[0], counts[1])
        } else {
            (0, 0)
        };
        let target_oid = if ahead > 0 {
            local
                .as_ref()
                .expect("ahead requires a local branch")
                .oid
                .clone()
        } else {
            remote_branch.oid.clone()
        };
        let status = self.status(path)?;
        let target = LocalBranch {
            name: local_branch.into(),
            oid: target_oid,
            current: status.branch.as_deref() == Some(local_branch),
            checked_out_at: local.as_ref().and_then(|b| {
                if b.current {
                    None
                } else {
                    b.checked_out_at.clone()
                }
            }),
        };
        let mut preview = self.branch_target_preview(path, &target, true)?;
        let upstream = self.upstream(path, local_branch)?;
        if !upstream.is_empty() && upstream != format!("refs/remotes/{remote}/{branch}") {
            preview.blocked_reason = Some(format!("Local {local_branch} already tracks {upstream}. Its tracking configuration will not be replaced."));
        }
        if ahead > 0 && behind > 0 {
            preview.blocked_reason = Some(format!("Local and remote histories diverged: {ahead} local and {behind} remote commits. Review a merge or rebase with Git; no commits will be discarded."));
        }
        let mut hash = Sha256::new();
        hash.update(preview.token.as_bytes());
        hash.update([0]);
        hash.update(remote.as_bytes());
        hash.update([0]);
        hash.update(remote_branch.oid.as_bytes());
        hash.update([0]);
        hash.update(&config);
        preview.token = format!("{:x}", hash.finalize());
        if config != self.remote_config_snapshot(path)? {
            return Err(AppError::new(
                "stale_preview",
                "Remote configuration changed. Review again.",
            ));
        }
        Ok(RemoteSwitchPreview {
            remote: remote.into(),
            remote_branch: branch.into(),
            remote_oid: remote_branch.oid.clone(),
            create,
            local_oid: local.as_ref().map(|b| b.oid.clone()),
            ahead,
            behind,
            switch: preview,
        })
    }
}
impl RemoteWriter for GitCli {
    fn fetch_remote(&self, path: &Path, remote: &str, branch: Option<&str>) -> Result<()> {
        self.fetch_remote_impl(path, remote, branch, false)
    }
    fn switch_remote_branch(
        &self,
        path: &Path,
        remote: &str,
        branch: &str,
        token: &str,
    ) -> Result<()> {
        self.switch_remote_target(path, remote, branch, branch, token)
    }
}
impl GitCli {
    fn switch_remote_target(
        &self,
        path: &Path,
        remote: &str,
        remote_branch: &str,
        branch: &str,
        token: &str,
    ) -> Result<()> {
        let preview = self.preview_remote_target(path, remote, remote_branch, branch)?;
        if preview.switch.token != token {
            return Err(AppError::new("stale_preview", "Local state, fetched remote revision or tracking configuration changed. Fetch and review again."));
        }
        if let Some(reason) = preview.switch.blocked_reason {
            return Err(AppError::new("switch_blocked", reason));
        }
        let confirmed_config = self.remote_config_snapshot(path)?;
        let local_ref = format!("refs/heads/{branch}");
        let remote_ref = format!("refs/remotes/{remote}/{remote_branch}");
        if preview.create {
            // Start from the reviewed immutable OID, not a mutable remote ref or DWIM expression.
            let args: Vec<OsString> = [
                "switch",
                "--no-guess",
                "--no-recurse-submodules",
                "--no-overwrite-ignore",
                "--no-track",
                "-c",
                branch,
                &preview.switch.target_oid,
            ]
            .iter()
            .map(OsString::from)
            .collect();
            run_write(path, &args, None)?;
        } else if preview.switch.source_branch.as_deref() != Some(branch) {
            let args: Vec<OsString> = [
                "switch",
                "--no-guess",
                "--no-recurse-submodules",
                "--no-overwrite-ignore",
                "--",
                branch,
            ]
            .iter()
            .map(OsString::from)
            .collect();
            run_write(path, &args, None)?;
        }
        // A checkout hook may have moved HEAD or changed files. Reinspect before integration.
        let status = self.status(path)?;
        if confirmed_config != self.remote_config_snapshot(path)? {
            return Err(AppError::new("operation_unknown", "Checked out the local branch, but remote/tracking configuration changed. Inspect it before retrying the pull."));
        }
        let expected_before_merge = if preview.create {
            preview.switch.target_oid.clone()
        } else {
            preview
                .local_oid
                .clone()
                .expect("existing local branch has an OID")
        };
        if status.branch.as_deref() != Some(branch)
            || status.head.as_deref() != Some(&expected_before_merge)
        {
            return Err(AppError::new(
                "operation_unknown",
                "Checkout changed HEAD unexpectedly. Inspect the repository before retrying.",
            ));
        }
        if !preview.create && preview.behind > 0 {
            // Recheck dirty/hidden state after checkout hooks, allowing the branch's current HEAD.
            let target = LocalBranch {
                name: branch.into(),
                oid: preview.switch.target_oid.clone(),
                current: true,
                checked_out_at: None,
            };
            let check = self.branch_target_preview(path, &target, true)?;
            if let Some(reason) = check.blocked_reason {
                return Err(AppError::new(
                    "operation_unknown",
                    format!("Checked out {branch}, but stopped before pull: {reason}"),
                ));
            }
            let args: Vec<OsString> = [
                "-c",
                "submodule.recurse=false",
                "merge",
                "--ff-only",
                "--no-edit",
                "--no-autostash",
                "--no-overwrite-ignore",
                &preview.switch.target_oid,
            ]
            .iter()
            .map(OsString::from)
            .collect();
            run_write(path, &args, None)?;
        }
        if self.upstream(path, branch)?.is_empty() {
            let args: Vec<OsString> = [
                "branch",
                &format!("--set-upstream-to={remote}/{remote_branch}"),
                "--",
                branch,
            ]
            .iter()
            .map(OsString::from)
            .collect();
            run_write(path, &args, None)?;
        }
        let after = self.status(path)?;
        if after.branch.as_deref() != Some(branch)
            || after.head.as_deref() != Some(&preview.switch.target_oid)
            || self.upstream(path, branch)? != remote_ref
            || self
                .optional_text(path, &["rev-parse", "--verify", &local_ref])?
                .as_deref()
                != Some(&preview.switch.target_oid)
        {
            return Err(AppError::new("operation_unknown", "Remote integration completed with an unexpected HEAD or upstream. Inspect Git state; no rollback was attempted."));
        }
        Ok(())
    }
}

impl GitCli {
    pub fn pull_upstream(&self, path: &Path) -> Result<BranchTracking> {
        let status = self.status(path)?;
        let branch = status
            .branch
            .ok_or_else(|| AppError::new("branch", "Check out a local branch before pulling."))?;
        let tracking = self
            .branch_tracking(path)?
            .into_iter()
            .find(|item| item.branch == branch)
            .ok_or_else(|| {
                AppError::new(
                    "branch",
                    "Current branch tracking is unavailable. Refresh and review again.",
                )
            })?;
        let remote = tracking
            .remote
            .as_deref()
            .filter(|remote| *remote != ".")
            .ok_or_else(|| {
                AppError::new(
                    "remote",
                    "Configure a remote upstream for this branch before pulling.",
                )
            })?;
        let remote_branch = tracking.remote_branch.as_deref().ok_or_else(|| {
            AppError::new(
                "remote_branch",
                "Configure a remote upstream for this branch before pulling.",
            )
        })?;
        self.validate_remote_selection(path, remote, Some(remote_branch))?;
        Ok(tracking)
    }
    pub fn preview_pull_current(&self, path: &Path) -> Result<RemoteSwitchPreview> {
        let tracking = self.pull_upstream(path)?;
        let preview = self.preview_remote_target(
            path,
            tracking.remote.as_deref().unwrap(),
            tracking.remote_branch.as_deref().unwrap(),
            &tracking.branch,
        )?;
        if preview.switch.source_branch.as_deref() != Some(&tracking.branch) {
            return Err(AppError::new(
                "stale_preview",
                "Branch or upstream changed. Close this review and try again.",
            ));
        }
        Ok(preview)
    }
    pub fn pull_current(&self, path: &Path, token: &str) -> Result<()> {
        let review = self.preview_pull_current(path)?;
        if review.create {
            return Err(AppError::new(
                "branch",
                "The current local branch no longer exists.",
            ));
        }
        self.switch_remote_target(
            path,
            &review.remote,
            &review.remote_branch,
            &review.switch.branch,
            token,
        )
    }
}
