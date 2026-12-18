use gitnova_core::Application;
use gitnova_domain::{SubmoduleLifecyclePreview, SubmoduleLifecycleRequest};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

fn git(root: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(root)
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
    String::from_utf8(out.stdout).unwrap().trim_end().into()
}
const MANIFEST: &str = "[submodule \"shared\"]\n\tpath = packages/child\n\turl = ../source\n";
struct Fixture {
    _dir: tempfile::TempDir,
    root: PathBuf,
    source: PathBuf,
    app: Application,
    id: String,
}
impl Fixture {
    fn new(committed: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("parent");
        let source = dir.path().join("source");
        for path in [&root, &source] {
            fs::create_dir(path).unwrap();
            git(path, &["init", "-b", "main"]);
            git(path, &["config", "user.name", "Fixture"]);
            git(path, &["config", "user.email", "fixture@example.invalid"]);
            git(path, &["config", "commit.gpgsign", "false"]);
        }
        git(&source, &["commit", "--allow-empty", "-m", "Library"]);
        fs::write(root.join(".gitmodules"), MANIFEST).unwrap();
        if committed {
            git(&root, &["add", ".gitmodules"]);
            git(&root, &["commit", "-m", "Declaration"]);
        }
        let app = Application::new(dir.path().join("catalog.json")).unwrap();
        let id = app.add_repository(&root).unwrap().workspaces[0]
            .selected_id
            .clone()
            .unwrap();
        Self {
            _dir: dir,
            root,
            source,
            app,
            id,
        }
    }
    fn request(&self, kind: &str) -> SubmoduleLifecycleRequest {
        SubmoduleLifecycleRequest {
            kind: kind.into(),
            path: "packages/child".into(),
            source: String::new(),
            id: String::new(),
        }
    }
    fn review(&self, kind: &str) -> SubmoduleLifecyclePreview {
        let p = self
            .app
            .preview_submodule_lifecycle(&self.id, &self.request(kind))
            .unwrap();
        assert!(p.blocked_reason.is_none(), "{:?}", p.blocked_reason);
        p
    }
    fn apply(&self, p: &SubmoduleLifecyclePreview) {
        let receipt = self
            .app
            .change_submodule_lifecycle(&self.id, &p.request, &p.token)
            .unwrap();
        assert_eq!(receipt.status, "succeeded", "{receipt:?}");
    }
}
#[test]
fn standalone_declaration_downloads_then_stages_the_reviewed_commit() {
    for committed in [true, false] {
        let f = Fixture::new(committed);
        let child = f.root.join("packages/child");
        if !committed {
            fs::create_dir_all(&child).unwrap();
        }
        let first = f.app.submodule_snapshot(&f.id).unwrap();
        assert!(first.submodules.is_empty());
        assert_eq!(first.declarations.len(), 1);
        assert_eq!(first.declarations[0].name, "shared");
        assert!(!first.declarations[0].checkout_present);
        let before = git(&f.root, &["ls-files", "--stage"]);
        let dl = f.review("download");
        assert!(!child.join(".git").exists());
        assert!(dl.download);
        assert_eq!(
            fs::canonicalize(&dl.request.source).unwrap(),
            fs::canonicalize(&f.source).unwrap()
        );
        f.apply(&dl);
        assert_eq!(git(&f.root, &["ls-files", "--stage"]), before);
        assert!(f.app.submodule_snapshot(&f.id).unwrap().declarations[0].checkout_present);
        assert!(f
            .app
            .preview_submodule_lifecycle(&f.id, &f.request("download"))
            .is_err());
        let stage = f.review("stage");
        let oid = git(&f.source, &["rev-parse", "HEAD"]);
        assert_eq!(stage.child_head.as_ref(), Some(&oid));
        f.apply(&stage);
        assert_eq!(git(&f.root, &["rev-parse", ":packages/child"]), oid);
        assert_eq!(
            fs::read_to_string(f.root.join(".gitmodules")).unwrap(),
            MANIFEST
        );
        assert_eq!(
            git(&f.root, &["submodule", "status", "--", "packages/child"])
                .split_whitespace()
                .next(),
            Some(oid.as_str())
        );
        let after = f.app.submodule_snapshot(&f.id).unwrap();
        assert!(after.declarations.is_empty());
        assert_eq!(after.submodules[0].checked_out_oid.as_ref(), Some(&oid));
        let commit = f.app.commit_preview(&f.id).unwrap();
        let receipt = f
            .app
            .create_commit(&f.id, "Record child", &commit.token)
            .unwrap();
        assert_eq!(receipt.status, "succeeded", "{receipt:?}");
        assert_eq!(git(&f.root, &["rev-parse", "HEAD:packages/child"]), oid);
        assert!(git(&f.root, &["status", "--porcelain"]).is_empty());
        git(&f.root, &["rm", "--cached", "packages/child"]);
        assert!(f
            .app
            .submodule_snapshot(&f.id)
            .unwrap()
            .declarations
            .is_empty());
    }
}
#[test]
fn review_blocks_changed_source_or_occupied_destination_without_writing() {
    let f = Fixture::new(true);
    let p = f.review("download");
    let file = f.root.join(".gitmodules");
    fs::write(&file, format!("{MANIFEST}# changed\n")).unwrap();
    let changed = f
        .app
        .change_submodule_lifecycle(&f.id, &p.request, &p.token);
    assert!(changed.is_err() || changed.unwrap().status != "succeeded");
    assert!(!f.root.join("packages").exists());
    fs::write(&file, format!("{MANIFEST}\turl = ../other\n")).unwrap();
    assert!(f
        .app
        .preview_submodule_lifecycle(&f.id, &f.request("download"))
        .is_err());
    fs::write(&file, MANIFEST).unwrap();
    let p = f.review("download");
    let path = f.root.join("packages/child");
    fs::create_dir_all(&path).unwrap();
    fs::write(path.join("notes"), "preserve").unwrap();
    let changed = f
        .app
        .change_submodule_lifecycle(&f.id, &p.request, &p.token);
    assert!(changed.is_err() || changed.unwrap().status != "succeeded");
    assert!(f.app.submodule_snapshot(&f.id).unwrap().declarations[0]
        .blocked_reason
        .is_some());
    assert_eq!(fs::read_to_string(path.join("notes")).unwrap(), "preserve");
    assert!(!path.join(".git").exists());
}
#[cfg(unix)]
#[test]
fn symlink_in_download_path_is_blocked() {
    let f = Fixture::new(true);
    std::os::unix::fs::symlink(&f.source, f.root.join("packages")).unwrap();
    assert!(f
        .app
        .preview_submodule_lifecycle(&f.id, &f.request("download"))
        .is_err());
    assert!(!f.source.join("child").exists());
}

#[test]
fn ambiguous_names_and_invalid_sources_never_authorize_a_download() {
    let f = Fixture::new(true);
    let manifest = f.root.join(".gitmodules");
    fs::write(&manifest, format!("{MANIFEST}\tpath = duplicate\n")).unwrap();
    let rows = f.app.submodule_snapshot(&f.id).unwrap().declarations;
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|row| row.blocked_reason.is_some()));
    for value in [
        "",
        "https://user:fixture-secret@example.invalid/project.git",
        "external::unsupported",
    ] {
        fs::write(&manifest, MANIFEST.replace("../source", value)).unwrap();
        let error = f
            .app
            .preview_submodule_lifecycle(&f.id, &f.request("download"))
            .unwrap_err();
        assert!(!error.message.contains("fixture-secret"));
    }
    assert!(!f.root.join("packages").exists());
}
