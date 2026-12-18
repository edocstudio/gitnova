use gitnova_core::Application;
use gitnova_domain::*;
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};
fn git(root: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(root)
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
    String::from_utf8(out.stdout).unwrap().trim_end().into()
}
fn init(path: &Path) {
    fs::create_dir(path).unwrap();
    git(path, &["init", "-b", "main"]);
    git(path, &["config", "user.name", "Fixture"]);
    git(path, &["config", "user.email", "fixture@example.invalid"]);
    git(path, &["config", "commit.gpgsign", "false"]);
    fs::write(path.join("file"), "base\n").unwrap();
    git(path, &["add", "."]);
    git(path, &["commit", "-m", "base"]);
}
struct F {
    _dir: tempfile::TempDir,
    root: PathBuf,
    source: PathBuf,
    app: Application,
    id: String,
}
fn fixture() -> F {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("parent");
    let source = dir.path().join("source");
    init(&root);
    init(&source);
    let app = Application::new(dir.path().join("catalog.json")).unwrap();
    let id = app.add_repository(&root).unwrap().workspaces[0]
        .selected_id
        .clone()
        .unwrap();
    F {
        _dir: dir,
        root,
        source,
        app,
        id,
    }
}
fn request(f: &F, kind: &str) -> SubmoduleLifecycleRequest {
    SubmoduleLifecycleRequest {
        kind: kind.into(),
        path: "child".into(),
        source: if kind == "add" {
            f.source.to_str().unwrap().into()
        } else {
            String::new()
        },
        id: String::new(),
    }
}
#[test]
fn add_download_and_remove_registration_keep_unrelated_staging_child_work_and_object_store() {
    let f = fixture();
    fs::write(f.root.join("prepared"), "staged unrelated\n").unwrap();
    git(&f.root, &["add", "prepared"]);
    let head = git(&f.root, &["rev-parse", "HEAD"]);
    let p = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "add"))
        .unwrap();
    assert!(p.download);
    assert!(p.blocked_reason.is_none(), "{:?}", p.blocked_reason);
    assert!(!f.root.join("child").exists());
    let r = f
        .app
        .change_submodule_lifecycle(&f.id, &p.request, &p.token)
        .unwrap();
    assert_eq!(r.status, "succeeded", "{r:?}");
    assert_eq!(git(&f.root, &["show", ":prepared"]), "staged unrelated");
    assert_eq!(git(&f.root, &["rev-parse", "HEAD"]), head);
    assert!(git(&f.root, &["ls-files", "--stage", "child"]).starts_with("160000 "));
    assert!(f.root.join("child/file").exists());
    let commit = f.app.commit_preview(&f.id).unwrap();
    assert!(commit.files.iter().any(|f| f.path.display == "child"));
    assert_eq!(
        f.app
            .create_commit(&f.id, "record child", &commit.token)
            .unwrap()
            .status,
        "succeeded"
    );
    let child = f.root.join("child");
    let oid = git(&child, &["rev-parse", "HEAD"]);
    let admin = git(&child, &["rev-parse", "--absolute-git-dir"]);
    fs::write(child.join("file"), "retain dirty child\n").unwrap();
    let p = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "remove"))
        .unwrap();
    assert!(p.blocked_reason.is_none(), "{:?}", p.blocked_reason);
    let r = f
        .app
        .change_submodule_lifecycle(&f.id, &p.request, &p.token)
        .unwrap();
    assert_eq!(r.status, "succeeded", "{r:?}");
    assert_eq!(git(&f.root, &["ls-files", "--", "child"]), "");
    assert_eq!(git(&child, &["rev-parse", "HEAD"]), oid);
    assert_eq!(
        fs::read_to_string(child.join("file")).unwrap(),
        "retain dirty child\n"
    );
    assert!(Path::new(&admin).exists());
    let commit = f.app.commit_preview(&f.id).unwrap();
    assert_eq!(
        f.app
            .create_commit(&f.id, "remove registration", &commit.token)
            .unwrap()
            .status,
        "succeeded"
    );
    assert!(p.recovery_dir.to_path().unwrap().join("index").exists());
}
#[test]
fn removed_submodule_can_be_added_again_without_overwriting_retained_objects() {
    let f = fixture();
    let add = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "add"))
        .unwrap();
    assert_eq!(
        f.app
            .change_submodule_lifecycle(&f.id, &add.request, &add.token)
            .unwrap()
            .status,
        "succeeded"
    );
    git(&f.root, &["commit", "-m", "register child"]);
    let child = f.root.join("child");
    let admin = PathBuf::from(git(&child, &["rev-parse", "--absolute-git-dir"]));
    let remove = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "remove"))
        .unwrap();
    assert_eq!(
        f.app
            .change_submodule_lifecycle(&f.id, &remove.request, &remove.token)
            .unwrap()
            .status,
        "succeeded"
    );
    git(&f.root, &["commit", "-m", "remove child"]);
    fs::remove_dir_all(&child).unwrap();
    let add = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "add"))
        .unwrap();
    assert!(add.registration_name.is_some());
    assert!(add.blocked_reason.is_none(), "{add:?}");
    assert_eq!(
        f.app
            .change_submodule_lifecycle(&f.id, &add.request, &add.token)
            .unwrap()
            .status,
        "succeeded"
    );
    assert!(admin.exists());
    assert_ne!(
        PathBuf::from(git(&child, &["rev-parse", "--absolute-git-dir"])),
        admin
    );
}
#[test]
fn existing_independent_child_is_attached_without_checkout_or_branch_change() {
    let f = fixture();
    let child = f.root.join("child");
    init(&child);
    let before = git(&child, &["rev-parse", "HEAD"]);
    let p = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "add"))
        .unwrap();
    assert!(!p.download);
    assert_eq!(p.child_head.as_deref(), Some(before.as_str()));
    let r = f
        .app
        .change_submodule_lifecycle(&f.id, &p.request, &p.token)
        .unwrap();
    assert_eq!(r.status, "succeeded", "{r:?}");
    assert_eq!(git(&child, &["symbolic-ref", "--short", "HEAD"]), "main");
    assert_eq!(git(&child, &["rev-parse", "HEAD"]), before);
}
#[test]
fn stale_parent_or_existing_foreign_lock_never_changes_registration() {
    let f = fixture();
    let p = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "add"))
        .unwrap();
    git(&f.root, &["config", "test.changed", "yes"]);
    let r = f
        .app
        .change_submodule_lifecycle(&f.id, &p.request, &p.token)
        .unwrap();
    assert_ne!(r.status, "succeeded");
    assert!(!f.root.join("child").exists());
    let p = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "add"))
        .unwrap();
    fs::write(f.root.join(".git/index.lock"), "foreign").unwrap();
    let r = f
        .app
        .change_submodule_lifecycle(&f.id, &p.request, &p.token)
        .unwrap();
    assert_ne!(r.status, "succeeded");
    assert_eq!(
        fs::read_to_string(f.root.join(".git/index.lock")).unwrap(),
        "foreign"
    );
    assert!(!f.root.join("child").exists());
}
#[test]
fn tracked_or_edited_manifest_destinations_and_path_escape_are_refused() {
    let f = fixture();
    let mut r = request(&f, "add");
    r.path = "../escape".into();
    assert!(f.app.preview_submodule_lifecycle(&f.id, &r).is_err());
    r.path = "file".into();
    let p = f.app.preview_submodule_lifecycle(&f.id, &r).unwrap();
    assert!(p.blocked_reason.is_some());
    assert_ne!(
        f.app
            .change_submodule_lifecycle(&f.id, &p.request, &p.token)
            .unwrap()
            .status,
        "succeeded"
    );
    assert_eq!(fs::read_to_string(f.root.join("file")).unwrap(), "base\n");
    fs::write(f.root.join(".gitmodules"), "# uncommitted manifest\n").unwrap();
    let p = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "add"))
        .unwrap();
    assert!(p.blocked_reason.is_some());
}

#[test]
fn paired_registration_unstage_and_restage_roundtrip_addition_and_removal_without_touching_child() {
    let f = fixture();
    let add = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "add"))
        .unwrap();
    assert_eq!(
        f.app
            .change_submodule_lifecycle(&f.id, &add.request, &add.token)
            .unwrap()
            .status,
        "succeeded"
    );
    fs::write(f.root.join("other"), "preserve staged\n").unwrap();
    git(&f.root, &["add", "other"]);
    fs::write(f.root.join("child/file"), "preserve dirty child\n").unwrap();
    let head = git(&f.root, &["rev-parse", "HEAD"]);
    let child_head = git(&f.root.join("child"), &["rev-parse", "HEAD"]);
    let manifest = fs::read(f.root.join(".gitmodules")).unwrap();
    for kind in ["unstage", "stage"] {
        let p = f
            .app
            .preview_submodule_lifecycle(&f.id, &request(&f, kind))
            .unwrap();
        assert!(p.blocked_reason.is_none(), "{:?}", p.blocked_reason);
        let result = f
            .app
            .change_submodule_lifecycle(&f.id, &p.request, &p.token)
            .unwrap();
        assert_eq!(result.status, "succeeded", "{result:?}");
        assert_eq!(
            !git(&f.root, &["ls-files", "child"]).is_empty(),
            kind == "stage"
        );
        assert_eq!(git(&f.root, &["show", ":other"]), "preserve staged");
        assert_eq!(fs::read(f.root.join(".gitmodules")).unwrap(), manifest);
        assert_eq!(git(&f.root, &["rev-parse", "HEAD"]), head);
        assert_eq!(
            git(&f.root.join("child"), &["rev-parse", "HEAD"]),
            child_head
        );
        assert_eq!(
            fs::read_to_string(f.root.join("child/file")).unwrap(),
            "preserve dirty child\n"
        );
    }
    git(&f.root, &["commit", "-m", "registration"]);
    let remove = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "remove"))
        .unwrap();
    assert_eq!(
        f.app
            .change_submodule_lifecycle(&f.id, &remove.request, &remove.token)
            .unwrap()
            .status,
        "succeeded"
    );
    let removed = fs::read(f.root.join(".gitmodules")).unwrap();
    for kind in ["unstage", "stage"] {
        let p = f
            .app
            .preview_submodule_lifecycle(&f.id, &request(&f, kind))
            .unwrap();
        let result = f
            .app
            .change_submodule_lifecycle(&f.id, &p.request, &p.token)
            .unwrap();
        assert_eq!(result.status, "succeeded", "{result:?}");
        assert_eq!(
            !git(&f.root, &["ls-files", "child"]).is_empty(),
            kind == "unstage"
        );
        assert_eq!(fs::read(f.root.join(".gitmodules")).unwrap(), removed);
        assert_eq!(
            fs::read_to_string(f.root.join("child/file")).unwrap(),
            "preserve dirty child\n"
        );
    }
}
#[test]
fn registration_index_refuses_other_manifest_changes_and_stale_child() {
    let f = fixture();
    let add = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "add"))
        .unwrap();
    assert_eq!(
        f.app
            .change_submodule_lifecycle(&f.id, &add.request, &add.token)
            .unwrap()
            .status,
        "succeeded"
    );
    let p = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "unstage"))
        .unwrap();
    git(&f.root.join("child"), &["config", "user.name", "Fixture"]);
    git(
        &f.root.join("child"),
        &["config", "user.email", "fixture@example.invalid"],
    );
    fs::write(f.root.join("child/new"), "new commit\n").unwrap();
    git(&f.root.join("child"), &["add", "new"]);
    git(&f.root.join("child"), &["commit", "-m", "changed child"]);
    let before = fs::read(f.root.join(".git/index")).unwrap();
    let result = f
        .app
        .change_submodule_lifecycle(&f.id, &p.request, &p.token);
    assert!(result.is_err() || result.unwrap().status != "succeeded");
    assert_eq!(fs::read(f.root.join(".git/index")).unwrap(), before);
    git(
        &f.root,
        &[
            "config",
            "--file",
            ".gitmodules",
            "submodule.other.path",
            "other",
        ],
    );
    assert!(f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "unstage"))
        .is_err());
}

#[test]
fn unstage_deleted_gitlink_with_unchanged_manifest_and_missing_checkout() {
    let f = fixture();
    let add = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "add"))
        .unwrap();
    assert_eq!(
        f.app
            .change_submodule_lifecycle(&f.id, &add.request, &add.token)
            .unwrap()
            .status,
        "succeeded"
    );
    git(&f.root, &["commit", "-m", "Record child"]);
    let child = f.root.join("child");
    let oid = git(&child, &["rev-parse", "HEAD"]);
    let manifest = fs::read(f.root.join(".gitmodules")).unwrap();
    git(&f.root, &["rm", "--cached", "child"]);
    fs::remove_dir_all(&child).unwrap();
    fs::write(f.root.join("prepared"), "unrelated staging\n").unwrap();
    git(&f.root, &["add", "prepared"]);
    let review = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "unstage"))
        .unwrap();
    assert!(review.blocked_reason.is_none(), "{review:?}");
    let receipt = f
        .app
        .change_submodule_lifecycle(&f.id, &review.request, &review.token)
        .unwrap();
    assert_eq!(receipt.status, "succeeded", "{receipt:?}");
    assert_eq!(git(&f.root, &["rev-parse", ":child"]), oid);
    assert_eq!(fs::read(f.root.join(".gitmodules")).unwrap(), manifest);
    assert_eq!(git(&f.root, &["show", ":prepared"]), "unrelated staging");
    assert!(!child.exists());
    let children = f.app.submodules(&f.id).unwrap();
    assert_eq!(children.len(), 1);
    assert!(!children[0].initialized);
}

#[test]
fn staged_declarations_keep_manifest_and_unrelated_entries_when_only_one_link_changes() {
    let f = fixture();
    let manifest = "[submodule \"shared.path\"]\n\tpath = child\n\turl = ../source\n\
                    [submodule \"shared.path.other\"]\n\tpath = sibling\n\turl = ../source\n";
    fs::write(f.root.join(".gitmodules"), manifest).unwrap();
    fs::write(f.root.join("prepared"), "preserve").unwrap();
    git(
        &f.root,
        &["clone", "--", f.source.to_str().unwrap(), "child"],
    );
    // The other declaration needs its own explicit manifest review.
    let pending = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "stage"))
        .unwrap_err();
    assert!(pending.message.contains("Stage .gitmodules separately"));
    assert!(git(&f.root, &["ls-files", ".gitmodules", "child"]).is_empty());
    git(&f.root, &["add", ".gitmodules", "prepared"]);
    let before = git(&f.root, &["ls-files", "--stage"]);
    let stage = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "stage"))
        .unwrap();
    assert_eq!(stage.registration_name.as_deref(), Some("shared.path"));
    assert!(stage.manifest_before.is_none() && stage.manifest_after.is_none());
    let receipt = f
        .app
        .change_submodule_lifecycle(&f.id, &stage.request, &stage.token)
        .unwrap();
    assert_eq!(receipt.status, "succeeded", "{receipt:?}");
    assert_eq!(
        git(&f.root, &["rev-parse", ":child"]),
        git(&f.source, &["rev-parse", "HEAD"])
    );
    assert!(git(&f.root, &["ls-files", "sibling"]).is_empty());
    assert_eq!(git(&f.root, &["show", ":prepared"]), "preserve");
    assert_eq!(git(&f.root, &["show", ":.gitmodules"]), manifest.trim_end());
    assert!(f.app.commit_preview(&f.id).is_ok());
    fs::rename(f.root.join("child"), f._dir.path().join("saved-child")).unwrap();
    let unstage = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "unstage"))
        .unwrap();
    assert!(unstage.manifest_before.is_none() && unstage.manifest_after.is_none());
    let receipt = f
        .app
        .change_submodule_lifecycle(&f.id, &unstage.request, &unstage.token)
        .unwrap();
    assert_eq!(receipt.status, "succeeded", "{receipt:?}");
    assert_eq!(git(&f.root, &["ls-files", "--stage"]), before);
    assert_eq!(
        fs::read_to_string(f.root.join(".gitmodules")).unwrap(),
        manifest
    );
    assert!(!f.root.join("child").exists());
}

#[test]
fn declaration_stage_rejects_changed_origin_and_preserves_parent_config() {
    let f = fixture();
    let manifest = "[submodule \"shared\"]\n\tpath = child\n\turl = ../source\n";
    fs::write(f.root.join(".gitmodules"), manifest).unwrap();
    git(&f.root, &["add", ".gitmodules"]);
    git(&f.root, &["commit", "-m", "Declaration only"]);
    git(&f.root, &["config", "submodule.shared.url", "../preserved"]);
    git(
        &f.root,
        &["clone", "--", f.source.to_str().unwrap(), "child"],
    );
    let stage = f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "stage"))
        .unwrap();
    assert!(stage.registration_name.is_none());
    let child = f.root.join("child");
    git(
        &child,
        &["remote", "set-url", "origin", f.root.to_str().unwrap()],
    );
    let result = f
        .app
        .change_submodule_lifecycle(&f.id, &stage.request, &stage.token);
    assert!(result.is_err() || result.unwrap().status != "succeeded");
    assert!(f
        .app
        .preview_submodule_lifecycle(&f.id, &request(&f, "stage"))
        .is_err());
    assert!(git(&f.root, &["ls-files", "child"]).is_empty());
    assert_eq!(
        git(&f.root, &["config", "submodule.shared.url"]),
        "../preserved"
    );
}
