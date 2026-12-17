use gitnova_core::Application;
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};
fn git(path: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(path)
        .args([
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.hooksPath=/dev/null",
        ])
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim_end().into()
}
fn commit(repo: &Path, file: &str, contents: &str) -> String {
    fs::write(repo.join(file), contents).unwrap();
    git(repo, &["add", "--", file]);
    git(repo, &["commit", "-m", contents]);
    git(repo, &["rev-parse", "HEAD"])
}
struct Fixture {
    _dir: tempfile::TempDir,
    writer: PathBuf,
    repo: PathBuf,
    app: Application,
    id: String,
}
fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let writer = dir.path().join("writer");
    let repo = dir.path().join("local");
    fs::create_dir(&writer).unwrap();
    git(&writer, &["init", "-b", "main"]);
    commit(&writer, "file.txt", "initial\n");
    git(
        dir.path(),
        &[
            "clone",
            "--",
            writer.to_str().unwrap(),
            repo.to_str().unwrap(),
        ],
    );
    for (key, value) in [
        ("user.name", "Fixture"),
        ("user.email", "fixture@example.invalid"),
        ("commit.gpgsign", "false"),
        ("core.hooksPath", ".git/hooks"),
        ("core.attributesFile", ".git/empty-attributes"),
    ] {
        git(&repo, &["config", key, value]);
    }
    let app = Application::new(dir.path().join("app/state.json")).unwrap();
    let catalog = app.add_repository(&repo).unwrap();
    let id = catalog.workspaces[0].selected_id.clone().unwrap();
    Fixture {
        _dir: dir,
        writer,
        repo,
        app,
        id,
    }
}
fn fetch(f: &Fixture, branch: Option<&str>) {
    let r = f.app.fetch_remote(&f.id, "origin", branch).unwrap();
    assert_eq!(r.status, "succeeded", "{}", r.summary);
}
#[test]
fn fetch_discovers_heads_and_tags_without_writing_local_branches_or_fetch_head() {
    let f = fixture();
    git(&f.writer, &["switch", "-c", "feature/api"]);
    let oid = commit(&f.writer, "api.txt", "new API\n");
    git(&f.writer, &["tag", "not-requested"]);
    let head = git(&f.repo, &["rev-parse", "HEAD"]);
    let index = fs::read(f.repo.join(".git/index")).unwrap();
    fs::write(f.repo.join(".git/FETCH_HEAD"), "preserved sentinel\n").unwrap();
    git(
        &f.repo,
        &[
            "config",
            "--add",
            "remote.origin.fetch",
            "+refs/heads/*:refs/heads/unsafe/*",
        ],
    );
    git(&f.repo, &["config", "remote.origin.pruneTags", "true"]);
    git(&f.repo, &["config", "remote.origin.tagOpt", "--tags"]);
    fetch(&f, None);
    let listing = f.app.remote_branches(&f.id).unwrap();
    assert_eq!(listing.remotes, vec!["origin"]);
    assert!(listing
        .branches
        .iter()
        .any(|b| b.name == "feature/api" && b.oid == oid));
    assert!(!listing.branches.iter().any(|b| b.name == "HEAD"));
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), head);
    assert_eq!(fs::read(f.repo.join(".git/index")).unwrap(), index);
    assert_eq!(
        fs::read_to_string(f.repo.join(".git/FETCH_HEAD")).unwrap(),
        "preserved sentinel\n"
    );
    assert!(git(
        &f.repo,
        &["for-each-ref", "--format=%(refname)", "refs/heads/unsafe"]
    )
    .is_empty());
    assert_eq!(git(&f.repo, &["rev-parse", "refs/tags/not-requested"]), oid);
}
#[test]
fn full_fetch_clears_deleted_remote_branches_without_touching_other_refs_or_work() {
    for background in [false, true] {
        let f = fixture();
        let base = git(&f.repo, &["rev-parse", "HEAD"]);
        git(&f.writer, &["switch", "-c", "promote/release-to-main"]);
        let promoted = commit(&f.writer, "promoted.txt", "selected files\n");
        git(&f.writer, &["tag", "server-removed"]);
        git(&f.writer, &["switch", "main"]);
        git(&f.writer, &["merge", "--no-ff", "promote/release-to-main"]);
        fetch(&f, None);
        git(&f.repo, &["branch", "promote/release-to-main", &promoted]);
        // Preserve coverage for existing repositories with overlapping remote namespaces.
        git(
            &f.repo,
            &[
                "config",
                "remote.origin/nested.url",
                f.writer.to_str().unwrap(),
            ],
        );
        git(
            &f.repo,
            &[
                "config",
                "remote.origin/nested.fetch",
                "+refs/heads/*:refs/remotes/origin/nested/*",
            ],
        );
        git(
            &f.repo,
            &["update-ref", "refs/remotes/origin/nested/keep", &base],
        );
        git(&f.writer, &["branch", "-d", "promote/release-to-main"]);
        git(&f.writer, &["tag", "-d", "server-removed"]);
        fs::write(f.repo.join("file.txt"), "dirty\n").unwrap();
        let index = fs::read(f.repo.join(".git/index")).unwrap();

        let stale = "refs/remotes/origin/promote/release-to-main";
        fetch(&f, Some("main"));
        assert_eq!(git(&f.repo, &["rev-parse", stale]), promoted);

        if background {
            assert_eq!(f.app.auto_fetch(&f.id).unwrap().as_deref(), Some("origin"));
        } else {
            fetch(&f, None);
        }
        assert!(git(&f.repo, &["for-each-ref", "--format=%(refname)", stale]).is_empty());
        assert_eq!(
            git(
                &f.repo,
                &["rev-parse", "refs/heads/promote/release-to-main"]
            ),
            promoted
        );
        assert_eq!(
            git(&f.repo, &["rev-parse", "refs/tags/server-removed"]),
            promoted
        );
        assert_eq!(
            git(&f.repo, &["rev-parse", "refs/remotes/origin/nested/keep"]),
            base
        );
        assert_eq!(
            git(&f.repo, &["symbolic-ref", "refs/remotes/origin/HEAD"]),
            "refs/remotes/origin/main"
        );
        assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), base);
        assert_eq!(fs::read(f.repo.join(".git/index")).unwrap(), index);
        assert_eq!(
            fs::read_to_string(f.repo.join("file.txt")).unwrap(),
            "dirty\n"
        );
    }
}

#[test]
fn full_fetch_preserves_tracking_refs_with_custom_mappings_and_when_remote_is_unavailable() {
    let f = fixture();
    let base = git(&f.repo, &["rev-parse", "HEAD"]);
    let tracking = "refs/remotes/origin/alias";
    git(&f.repo, &["update-ref", tracking, &base]);
    git(
        &f.repo,
        &[
            "config",
            "--add",
            "remote.origin.fetch",
            "+refs/heads/main:refs/remotes/origin/alias",
        ],
    );
    fetch(&f, None);
    assert_eq!(git(&f.repo, &["rev-parse", tracking]), base);

    git(
        &f.repo,
        &[
            "config",
            "--replace-all",
            "remote.origin.fetch",
            "+refs/heads/*:refs/remotes/origin/*",
        ],
    );
    git(
        &f.repo,
        &[
            "remote",
            "set-url",
            "origin",
            f._dir.path().join("missing").to_str().unwrap(),
        ],
    );
    assert!(f.app.auto_fetch(&f.id).is_err());
    assert_eq!(git(&f.repo, &["rev-parse", tracking]), base);
}

#[test]
fn fetch_preserves_conflicting_local_tags_and_refreshes_branches_and_new_tags() {
    for background in [false, true] {
        let f = fixture();
        let head = git(&f.repo, &["rev-parse", "HEAD"]);
        git(&f.repo, &["tag", "0.0.34"]);
        git(
            &f.repo,
            &["tag", "-a", "annotated", "-m", "local annotation"],
        );
        let annotation = git(&f.repo, &["rev-parse", "refs/tags/annotated"]);
        let incoming = commit(&f.writer, "remote.txt", "incoming\n");
        git(&f.writer, &["tag", "0.0.34"]);
        git(
            &f.writer,
            &["tag", "-a", "annotated", "-m", "remote annotation"],
        );
        git(&f.writer, &["tag", "0.0.35"]);
        git(
            &f.writer,
            &["tag", "-a", "new-annotated", "-m", "new annotation"],
        );
        git(&f.repo, &["config", "remote.origin.tagOpt", "--tags"]);
        fs::write(f.repo.join("file.txt"), "staged\n").unwrap();
        git(&f.repo, &["add", "file.txt"]);
        fs::write(f.repo.join("file.txt"), "unstaged\n").unwrap();
        fs::write(f.repo.join("draft.txt"), "untracked\n").unwrap();
        fs::write(f.repo.join(".git/FETCH_HEAD"), "sentinel\n").unwrap();
        let index = fs::read(f.repo.join(".git/index")).unwrap();
        let config = fs::read(f.repo.join(".git/config")).unwrap();
        if background {
            assert_eq!(f.app.auto_fetch(&f.id).unwrap().as_deref(), Some("origin"));
        } else {
            fetch(&f, Some("main"));
        }
        assert_eq!(git(&f.repo, &["rev-parse", "origin/main"]), incoming);
        assert_eq!(git(&f.repo, &["rev-parse", "refs/tags/0.0.34"]), head);
        assert_eq!(
            git(&f.repo, &["rev-parse", "refs/tags/annotated"]),
            annotation
        );
        assert_eq!(git(&f.repo, &["rev-parse", "refs/tags/0.0.35"]), incoming);
        assert_eq!(git(&f.repo, &["rev-parse", "new-annotated^{}"]), incoming);
        assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), head);
        assert_eq!(fs::read(f.repo.join(".git/index")).unwrap(), index);
        assert_eq!(fs::read(f.repo.join(".git/config")).unwrap(), config);
        assert_eq!(
            fs::read_to_string(f.repo.join("file.txt")).unwrap(),
            "unstaged\n"
        );
        assert_eq!(
            fs::read_to_string(f.repo.join("draft.txt")).unwrap(),
            "untracked\n"
        );
        assert_eq!(
            fs::read_to_string(f.repo.join(".git/FETCH_HEAD")).unwrap(),
            "sentinel\n"
        );
        // Repeat against the same destination to cover already imported names.
        fetch(&f, None);
    }
}
#[test]
fn remote_only_branch_creates_a_local_tracking_branch_at_reviewed_revision() {
    let f = fixture();
    git(&f.writer, &["switch", "-c", "feature/api"]);
    let oid = commit(&f.writer, "api.txt", "latest API\n");
    fetch(&f, None);
    let before = git(&f.repo, &["show-ref"]);
    let preview = f
        .app
        .preview_remote_switch(&f.id, "origin", "feature/api")
        .unwrap();
    assert!(preview.create);
    assert!(preview.switch.blocked_reason.is_none());
    assert_eq!(preview.switch.target_oid, oid);
    assert_eq!(git(&f.repo, &["show-ref"]), before);
    let receipt = f
        .app
        .switch_remote_branch(&f.id, "origin", "feature/api", &preview.switch.token)
        .unwrap();
    assert_eq!(
        receipt.status, "succeeded",
        "{} {:?}",
        receipt.summary, receipt.recovery
    );
    assert_eq!(git(&f.repo, &["branch", "--show-current"]), "feature/api");
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), oid);
    assert_eq!(
        git(
            &f.repo,
            &["rev-parse", "--symbolic-full-name", "@{upstream}"]
        ),
        "refs/remotes/origin/feature/api"
    );
    assert_eq!(
        fs::read_to_string(f.repo.join("api.txt")).unwrap(),
        "latest API\n"
    );
}
#[test]
fn current_local_branch_pulls_by_fast_forward_and_keeps_ahead_commits() {
    let f = fixture();
    let remote = commit(&f.writer, "file.txt", "remote update\n");
    fetch(&f, Some("main"));
    let preview = f
        .app
        .preview_remote_switch(&f.id, "origin", "main")
        .unwrap();
    assert_eq!((preview.ahead, preview.behind), (0, 1));
    assert!(!preview.create);
    assert!(preview.switch.blocked_reason.is_none());
    let receipt = f
        .app
        .switch_remote_branch(&f.id, "origin", "main", &preview.switch.token)
        .unwrap();
    assert_eq!(receipt.status, "succeeded", "{}", receipt.summary);
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), remote);
    assert_eq!(
        fs::read_to_string(f.repo.join("file.txt")).unwrap(),
        "remote update\n"
    );
    let local = commit(&f.repo, "local.txt", "unpushed local\n");
    let preview = f
        .app
        .preview_remote_switch(&f.id, "origin", "main")
        .unwrap();
    assert_eq!((preview.ahead, preview.behind), (1, 0));
    assert_eq!(
        f.app
            .switch_remote_branch(&f.id, "origin", "main", &preview.switch.token)
            .unwrap()
            .status,
        "succeeded"
    );
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), local);
}
#[test]
fn divergence_dirty_work_and_other_worktree_never_get_overwritten() {
    let f = fixture();
    let local = commit(&f.repo, "local.txt", "local work\n");
    commit(&f.writer, "remote.txt", "remote work\n");
    fetch(&f, Some("main"));
    let preview = f
        .app
        .preview_remote_switch(&f.id, "origin", "main")
        .unwrap();
    assert!(preview
        .switch
        .blocked_reason
        .as_deref()
        .unwrap()
        .contains("diverged"));
    assert_ne!(
        f.app
            .switch_remote_branch(&f.id, "origin", "main", &preview.switch.token)
            .unwrap()
            .status,
        "succeeded"
    );
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), local);
    git(&f.writer, &["branch", "feature"]);
    fetch(&f, None);
    let preview = f
        .app
        .preview_remote_switch(&f.id, "origin", "feature")
        .unwrap();
    fs::write(f.repo.join("file.txt"), "unsaved work\n").unwrap();
    assert_ne!(
        f.app
            .switch_remote_branch(&f.id, "origin", "feature", &preview.switch.token)
            .unwrap()
            .status,
        "succeeded"
    );
    assert_eq!(
        fs::read_to_string(f.repo.join("file.txt")).unwrap(),
        "unsaved work\n"
    );
    git(&f.repo, &["restore", "file.txt"]);
    git(&f.repo, &["branch", "feature", "origin/feature"]);
    let linked = f._dir.path().join("linked");
    git(
        &f.repo,
        &["worktree", "add", linked.to_str().unwrap(), "feature"],
    );
    assert!(f
        .app
        .preview_remote_switch(&f.id, "origin", "feature")
        .unwrap()
        .switch
        .blocked_reason
        .as_deref()
        .unwrap()
        .contains("another worktree"));
}
#[test]
fn moved_remote_or_tracking_config_invalidates_review_and_upstream_collisions_block() {
    let f = fixture();
    git(&f.writer, &["switch", "-c", "feature"]);
    commit(&f.writer, "file.txt", "feature one\n");
    fetch(&f, None);
    let preview = f
        .app
        .preview_remote_switch(&f.id, "origin", "feature")
        .unwrap();
    commit(&f.writer, "file.txt", "feature two\n");
    fetch(&f, Some("feature"));
    assert_ne!(
        f.app
            .switch_remote_branch(&f.id, "origin", "feature", &preview.switch.token)
            .unwrap()
            .status,
        "succeeded"
    );
    assert_eq!(git(&f.repo, &["branch", "--show-current"]), "main");
    let preview = f
        .app
        .preview_remote_switch(&f.id, "origin", "feature")
        .unwrap();
    git(
        &f.repo,
        &[
            "config",
            "remote.origin.pushurl",
            "https://example.invalid/changed",
        ],
    );
    assert_ne!(
        f.app
            .switch_remote_branch(&f.id, "origin", "feature", &preview.switch.token)
            .unwrap()
            .status,
        "succeeded"
    );
    git(&f.repo, &["branch", "feature", "main"]);
    git(
        &f.repo,
        &["branch", "--set-upstream-to=origin/main", "feature"],
    );
    assert!(f
        .app
        .preview_remote_switch(&f.id, "origin", "feature")
        .unwrap()
        .switch
        .blocked_reason
        .as_deref()
        .unwrap()
        .contains("already tracks"));
}
#[test]
fn failed_fetch_reports_recovery_and_does_not_integrate_or_erase_work() {
    let f = fixture();
    let before = git(&f.repo, &["rev-parse", "HEAD"]);
    fs::write(f.repo.join("file.txt"), "unsaved\n").unwrap();
    git(
        &f.repo,
        &[
            "remote",
            "set-url",
            "origin",
            f._dir.path().join("missing").to_str().unwrap(),
        ],
    );
    let receipt = f.app.fetch_remote(&f.id, "origin", Some("main")).unwrap();
    assert_ne!(receipt.status, "succeeded");
    assert!(receipt.recovery.unwrap().contains("partially"));
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), before);
    assert_eq!(
        fs::read_to_string(f.repo.join("file.txt")).unwrap(),
        "unsaved\n"
    );
    assert!(f
        .app
        .preview_remote_switch(&f.id, "origin", "--discard-changes")
        .is_err());
    assert_ne!(
        f.app
            .fetch_remote(&f.id, "https://example.invalid/arbitrary", None)
            .unwrap()
            .status,
        "succeeded"
    );
}

#[cfg(unix)]
#[test]
fn configured_custom_transport_is_not_executed_by_fetch() {
    let f = fixture();
    let marker = f._dir.path().join("helper-must-not-run");
    git(&f.repo, &["config", "protocol.ext.allow", "always"]);
    git(
        &f.repo,
        &[
            "remote",
            "set-url",
            "origin",
            &format!("ext::touch {}", marker.display()),
        ],
    );
    let receipt = f.app.fetch_remote(&f.id, "origin", None).unwrap();
    assert_ne!(receipt.status, "succeeded");
    assert!(!marker.exists());
    assert!(receipt.summary.contains("not allowed"));
}

#[cfg(unix)]
#[test]
fn checkout_hook_moving_head_stops_before_fast_forward() {
    use std::os::unix::fs::PermissionsExt;
    let f = fixture();
    git(&f.writer, &["switch", "-c", "feature"]);
    commit(&f.writer, "feature.txt", "first\n");
    fetch(&f, None);
    git(&f.repo, &["branch", "feature", "origin/feature"]);
    commit(&f.writer, "feature.txt", "second\n");
    fetch(&f, Some("feature"));
    let preview = f
        .app
        .preview_remote_switch(&f.id, "origin", "feature")
        .unwrap();
    let main = git(&f.repo, &["rev-parse", "main"]);
    let hook = f.repo.join(".git/hooks/post-checkout");
    fs::write(
        &hook,
        format!("#!/bin/sh\ngit update-ref refs/heads/feature {main}\n"),
    )
    .unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    let receipt = f
        .app
        .switch_remote_branch(&f.id, "origin", "feature", &preview.switch.token)
        .unwrap();
    assert_eq!(receipt.status, "unknown");
    assert!(receipt.summary.contains("HEAD unexpectedly"));
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), main);
    assert_eq!(git(&f.repo, &["show", ":feature.txt"]), "first");
}

#[test]
fn direct_pull_preserves_current_branch_when_upstream_has_a_different_name() {
    let f = fixture();
    let before = git(&f.repo, &["rev-parse", "HEAD"]);
    git(&f.repo, &["branch", "release"]);
    git(&f.writer, &["switch", "-c", "release"]);
    let target = commit(&f.writer, "file.txt", "release update\n");
    git(
        &f.repo,
        &["config", "branch.main.merge", "refs/heads/release"],
    );
    // Source resolution works before the upstream has ever been fetched.
    let source = f.app.pull_upstream(&f.id).unwrap();
    assert_eq!(source.branch, "main");
    assert_eq!(source.remote_branch.as_deref(), Some("release"));
    fetch(&f, Some("release"));
    let review = f.app.preview_pull_current(&f.id).unwrap();
    assert_eq!(review.switch.branch, "main");
    assert_eq!(review.remote_branch, "release");
    assert_eq!((review.ahead, review.behind), (0, 1));
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), before);
    git(&f.repo, &["config", "branch.main.merge", "refs/heads/main"]);
    assert_eq!(
        f.app
            .pull_current(&f.id, &review.switch.token)
            .unwrap()
            .status,
        "failed"
    );
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), before);
    git(
        &f.repo,
        &["config", "branch.main.merge", "refs/heads/release"],
    );
    let receipt = f.app.pull_current(&f.id, &review.switch.token).unwrap();
    assert_eq!(receipt.status, "succeeded", "{}", receipt.summary);
    assert_eq!(git(&f.repo, &["branch", "--show-current"]), "main");
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), target);
    assert_eq!(git(&f.repo, &["rev-parse", "release"]), before);
    assert_eq!(
        git(
            &f.repo,
            &["rev-parse", "--symbolic-full-name", "@{upstream}"]
        ),
        "refs/remotes/origin/release"
    );
}

#[test]
fn direct_pull_revalidates_dirty_state_and_blocks_divergence_and_missing_upstream() {
    let f = fixture();
    commit(&f.writer, "file.txt", "remote update\n");
    fetch(&f, Some("main"));
    let review = f.app.preview_pull_current(&f.id).unwrap();
    let original = git(&f.repo, &["rev-parse", "HEAD"]);
    fs::write(f.repo.join("file.txt"), "uncommitted\n").unwrap();
    let receipt = f.app.pull_current(&f.id, &review.switch.token).unwrap();
    assert_eq!(receipt.status, "failed");
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), original);
    assert_eq!(
        fs::read_to_string(f.repo.join("file.txt")).unwrap(),
        "uncommitted\n"
    );
    commit(&f.repo, "file.txt", "local commit\n");
    let local = git(&f.repo, &["rev-parse", "HEAD"]);
    let diverged = f.app.preview_pull_current(&f.id).unwrap();
    assert_eq!((diverged.ahead, diverged.behind), (1, 1));
    assert_eq!(diverged.remote_oid, git(&f.writer, &["rev-parse", "HEAD"]));
    assert_ne!(diverged.remote_oid, local);
    assert_eq!(diverged.switch.target_oid, local);
    assert!(diverged
        .switch
        .blocked_reason
        .as_deref()
        .unwrap()
        .contains("diverged"));
    assert_eq!(
        f.app
            .pull_current(&f.id, &diverged.switch.token)
            .unwrap()
            .status,
        "failed"
    );
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), local);
    git(&f.repo, &["branch", "--unset-upstream"]);
    assert!(f.app.pull_upstream(&f.id).is_err());
    assert!(f.app.preview_pull_current(&f.id).is_err());
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), local);
}

#[test]
fn auto_fetch_refreshes_tracking_and_tags_without_touching_work_index_or_receipt_history() {
    let f = fixture();
    fs::write(f.repo.join("file.txt"), "staged local\n").unwrap();
    git(&f.repo, &["add", "file.txt"]);
    fs::write(f.repo.join("file.txt"), "unstaged local\n").unwrap();
    fs::write(f.repo.join("draft.txt"), "draft\n").unwrap();
    let head = git(&f.repo, &["rev-parse", "HEAD"]);
    let index = fs::read(f.repo.join(".git/index")).unwrap();
    let config = fs::read(f.repo.join(".git/config")).unwrap();
    fs::write(f.repo.join(".git/FETCH_HEAD"), "keep fetch head\n").unwrap();
    let incoming = commit(&f.writer, "remote.txt", "remote update\n");
    git(&f.writer, &["tag", "remote-only-tag"]);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let hook = f.repo.join(".git/hooks/reference-transaction");
        fs::write(&hook, "#!/bin/sh\ntouch hook-must-not-run\n").unwrap();
        fs::set_permissions(hook, fs::Permissions::from_mode(0o755)).unwrap();
    }
    assert_eq!(f.app.auto_fetch(&f.id).unwrap().as_deref(), Some("origin"));
    assert_eq!(git(&f.repo, &["rev-parse", "origin/main"]), incoming);
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), head);
    assert_eq!(fs::read(f.repo.join(".git/index")).unwrap(), index);
    assert_eq!(fs::read(f.repo.join(".git/config")).unwrap(), config);
    assert_eq!(
        fs::read_to_string(f.repo.join("file.txt")).unwrap(),
        "unstaged local\n"
    );
    assert_eq!(
        fs::read_to_string(f.repo.join("draft.txt")).unwrap(),
        "draft\n"
    );
    assert_eq!(
        fs::read_to_string(f.repo.join(".git/FETCH_HEAD")).unwrap(),
        "keep fetch head\n"
    );
    assert_eq!(git(&f.repo, &["tag"]), "remote-only-tag");
    assert_eq!(git(&f.repo, &["rev-parse", "remote-only-tag"]), incoming);
    assert!(!f.repo.join("hook-must-not-run").exists());
    assert!(!f._dir.path().join("app/operations").exists());
}
#[test]
fn auto_fetch_respects_operation_lock_and_pending_native_merge() {
    let f = fixture();
    let old = git(&f.repo, &["rev-parse", "origin/main"]);
    commit(&f.writer, "remote.txt", "new incoming\n");
    let guard = gitnova_git::GitCli.acquire_operation(&f.repo).unwrap();
    assert!(f.app.auto_fetch(&f.id).is_err());
    drop(guard);
    fs::write(f.repo.join(".git/MERGE_HEAD"), format!("{old}\n")).unwrap();
    assert!(f.app.auto_fetch(&f.id).unwrap().is_none());
    assert_eq!(git(&f.repo, &["rev-parse", "origin/main"]), old);
    fs::remove_file(f.repo.join(".git/MERGE_HEAD")).unwrap();
    assert!(f.app.auto_fetch(&f.id).unwrap().is_some());
}
#[test]
fn auto_fetch_prefers_upstream_remote_and_skips_repositories_without_remotes() {
    let f = fixture();
    git(&f.repo, &["remote", "rename", "origin", "company"]);
    git(
        &f.repo,
        &["remote", "add", "origin", "/missing-auto-fetch-remote"],
    );
    let incoming = commit(&f.writer, "remote.txt", "company incoming\n");
    assert_eq!(f.app.auto_fetch(&f.id).unwrap().as_deref(), Some("company"));
    assert_eq!(git(&f.repo, &["rev-parse", "company/main"]), incoming);
    git(&f.repo, &["remote", "remove", "origin"]);
    git(&f.repo, &["remote", "remove", "company"]);
    assert!(f.app.auto_fetch(&f.id).unwrap().is_none());
}

#[test]
fn pull_and_remote_checkout_fast_forward_over_matching_retained_child() {
    for direct_pull in [true, false] {
        let f = fixture();
        let child_source = f._dir.path().join("source");
        fs::create_dir(&child_source).unwrap();
        git(&child_source, &["init", "-b", "main"]);
        let child_oid = commit(&child_source, "child.txt", "recorded child");
        git(
            &f.writer,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                child_source.to_str().unwrap(),
                "dpfunction",
            ],
        );
        git(&f.writer, &["commit", "-m", "Register child"]);
        fetch(&f, Some("main"));
        git(&f.repo, &["switch", "-c", "release", "origin/main"]);
        git(
            &f.repo,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "update",
                "--init",
            ],
        );
        let receipt = if direct_pull {
            git(&f.repo, &["switch", "--no-recurse-submodules", "main"]);
            assert_eq!(git(&f.repo, &["status", "--porcelain"]), "?? dpfunction/");
            let review = f.app.preview_pull_current(&f.id).unwrap();
            assert!(
                review.switch.blocked_reason.is_none(),
                "{:?}",
                review.switch.blocked_reason
            );
            for draft in ["dpfunction/draft", "parent-draft"] {
                let path = f.repo.join(draft);
                fs::write(&path, "preserve").unwrap();
                assert!(f
                    .app
                    .preview_pull_current(&f.id)
                    .unwrap()
                    .switch
                    .blocked_reason
                    .is_some());
                assert_ne!(
                    f.app
                        .pull_current(&f.id, &review.switch.token)
                        .unwrap()
                        .status,
                    "succeeded"
                );
                assert_eq!(fs::read_to_string(&path).unwrap(), "preserve");
                fs::remove_file(path).unwrap();
            }
            let fresh = f.app.preview_pull_current(&f.id).unwrap();
            f.app.pull_current(&f.id, &fresh.switch.token).unwrap()
        } else {
            let review = f
                .app
                .preview_remote_switch(&f.id, "origin", "main")
                .unwrap();
            assert!(review.switch.blocked_reason.is_none());
            f.app
                .switch_remote_branch(&f.id, "origin", "main", &review.switch.token)
                .unwrap()
        };
        assert_eq!(receipt.status, "succeeded", "{}", receipt.summary);
        assert_eq!(git(&f.repo, &["branch", "--show-current"]), "main");
        assert_eq!(
            git(&f.repo, &["rev-parse", "HEAD"]),
            git(&f.writer, &["rev-parse", "HEAD"])
        );
        assert_eq!(
            git(&f.repo.join("dpfunction"), &["rev-parse", "HEAD"]),
            child_oid
        );
        assert!(git(&f.repo, &["status", "--porcelain"]).is_empty());
        assert!(git(&f.repo, &["stash", "list"]).is_empty());
    }
}

#[test]
fn fetch_preserves_existing_case_and_updates_unrelated_heads() {
    let f = fixture();
    let old = git(&f.writer, &["rev-parse", "HEAD"]);
    git(&f.writer, &["branch", "data_v3"]);
    fetch(&f, None);
    let lower = commit(&f.writer, "file.txt", "lower");
    git(&f.writer, &["branch", "-f", "data_v3", &lower]);
    // Packed refs can advertise both spellings even on a case-insensitive Mac.
    git(&f.writer, &["pack-refs", "--all"]);
    git(&f.writer, &["branch", "data_V3", &old]);
    let main = commit(&f.writer, "file.txt", "main update");
    assert_eq!(
        git(&f.writer, &["branch", "--list", "data*"])
            .lines()
            .count(),
        2
    );
    fetch(&f, None);
    assert_eq!(git(&f.repo, &["rev-parse", "origin/data_v3"]), lower);
    assert_eq!(git(&f.repo, &["rev-parse", "origin/main"]), main);
    if f.repo.join(".git/head").exists() {
        let receipt = f
            .app
            .fetch_remote(&f.id, "origin", Some("data_V3"))
            .unwrap();
        assert_eq!(receipt.status, "failed");
        assert!(receipt.summary.contains("data_v3"));
    } else {
        assert_eq!(git(&f.repo, &["rev-parse", "origin/data_V3"]), old);
    }
    let latest = commit(&f.writer, "file.txt", "auto update");
    assert!(f.app.auto_fetch(&f.id).unwrap().is_some());
    assert_eq!(git(&f.repo, &["rev-parse", "origin/main"]), latest);
    assert_eq!(git(&f.repo, &["rev-parse", "origin/data_v3"]), lower);
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), old);
}
