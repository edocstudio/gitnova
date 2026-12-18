//! A .gitmodules entry alone identifies a source, never a recorded commit.
//! Download and registration staging require two distinct reviews.
use crate::{checked_child, module_names};
use gitnova_domain::*;
use gitnova_git::{path_from_bytes, GitCli, StatusReader};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

const INVALID: &str = "Check the path and URL in .gitmodules before continuing.";
const CHANGED: &str = "The submodule declaration changed. Refresh and review again.";
const OCCUPIED: &str =
    "The destination contains files or another repository. Inspect it before continuing.";

fn blocked(reason: &str) -> AppError {
    AppError::new("submodule_blocked", reason)
}

#[derive(Default)]
struct Tracked {
    links: BTreeSet<PathBuf>,
    files: BTreeSet<PathBuf>,
}

impl Tracked {
    fn collect(&mut self, records: &[u8]) -> Result<()> {
        for record in records.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            let tab = record
                .iter()
                .position(|b| *b == b'\t')
                .ok_or_else(|| blocked(INVALID))?;
            let path = path_from_bytes(record[tab + 1..].to_vec())?;
            let entries = if record.starts_with(b"160000 ") {
                &mut self.links
            } else {
                &mut self.files
            };
            entries.insert(path);
        }
        Ok(())
    }

    fn overlaps(&self, path: &Path) -> bool {
        [&self.files, &self.links].iter().any(|entries| {
            path.ancestors().any(|p| entries.contains(p))
                || entries
                    .range(path.to_owned()..)
                    .next()
                    .is_some_and(|p| p.starts_with(path))
        })
    }
}

fn checkout_present(root: &Path, path: &Path) -> Result<bool> {
    let child = checked_child(root, path)?;
    for dir in child.ancestors().skip(1).take_while(|p| *p != root) {
        if fs::symlink_metadata(dir.join(".git")).is_ok() {
            return Err(blocked(OCCUPIED));
        }
    }
    match fs::symlink_metadata(&child) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Ok(m) if m.is_dir() => {
            if fs::symlink_metadata(child.join(".git")).is_ok_and(|m| m.is_file() || m.is_dir()) {
                Ok(true)
            } else if fs::read_dir(child)?.next().is_none() {
                Ok(false)
            } else {
                Err(blocked(OCCUPIED))
            }
        }
        _ => Err(blocked(OCCUPIED)),
    }
}

pub fn declarations(
    git: &GitCli,
    root: &Path,
    status: &RepoStatus,
    indexed: &[Submodule],
) -> Result<Vec<SubmoduleDeclaration>> {
    let mut names = module_names(git, root)?;
    if names.len() > 256 {
        return Err(AppError::new(
            "safety_budget",
            "Submodule discovery exceeds 256 relations.",
        ));
    }
    let registrations = names.clone();
    for row in indexed.iter().filter(|sub| sub.depth == 0) {
        names.remove(&row.relative_path.to_path()?);
    }
    if names.is_empty() {
        return Ok(vec![]);
    }
    // A HEAD link absent from the index is a staged removal. Never treat
    // that as permission to clone another version over a retained child.
    let mut tracked = Tracked::default();
    tracked.collect(
        &git.read(
            root,
            &["ls-files".as_ref(), "--stage".as_ref(), "-z".as_ref()],
            4 * 1024 * 1024,
        )?
        .bytes,
    )?;
    if let Some(head) = &status.head {
        tracked.collect(
            &git.read(
                root,
                &[
                    "ls-tree".as_ref(),
                    "-r".as_ref(),
                    "-z".as_ref(),
                    head.as_ref(),
                ],
                4 * 1024 * 1024,
            )?
            .bytes,
        )?;
    }
    let mut entries = vec![];
    for (path, name) in names {
        if tracked.links.contains(&path) {
            continue;
        }
        let valid = path.to_str().is_some_and(|value| {
            value.len() <= 512
                && !value.chars().any(char::is_control)
                && !value.split('/').any(|part| {
                    part.is_empty() || part == "." || part.eq_ignore_ascii_case(".gitmodules")
                })
        });
        let state = if !valid
            || name.chars().any(char::is_control)
            || registrations.iter().any(|(other, other_name)| {
                other != &path
                    && (other_name == &name || other.starts_with(&path) || path.starts_with(other))
            }) {
            Err(blocked(INVALID))
        } else if tracked.overlaps(&path) {
            Err(blocked(
                "The destination already contains tracked parent files.",
            ))
        } else {
            checkout_present(root, &path)
        };
        entries.push(SubmoduleDeclaration {
            name,
            path: NativePath::new(&path),
            checkout_present: matches!(state, Ok(true)),
            blocked_reason: state.err().map(|e| e.message),
        });
    }
    entries.sort_by(|a, b| a.path.hex.cmp(&b.path.hex));
    Ok(entries)
}

fn plan(
    git: &GitCli,
    root: &Path,
    r: &SubmoduleLifecycleRequest,
) -> Result<(SubmoduleLifecyclePreview, String)> {
    if r.id.len() != 32 || !r.id.bytes().all(|v| v.is_ascii_hexdigit()) {
        return Err(blocked(CHANGED));
    }
    let status = git.status(root)?;
    let state = git.head_index_snapshot(root)?;
    let file = root.join(".gitmodules");
    let manifest = super::lifecycle::bytes(&file, 65536)?.ok_or_else(|| blocked(CHANGED))?;
    let entry = declarations(git, root, &status, &[])?
        .into_iter()
        .find(|row| row.path == NativePath::new(Path::new(&r.path)))
        .ok_or_else(|| blocked(CHANGED))?;
    if let Some(reason) = entry.blocked_reason {
        return Err(blocked(&reason));
    }
    if entry.checkout_present {
        return Err(blocked(OCCUPIED));
    }
    let path = entry.path.to_path()?;
    let raw = git
        .optional_text(
            root,
            &[
                "config",
                "--no-includes",
                "--file",
                ".gitmodules",
                "--null",
                "--get-all",
                &format!("submodule.{}.url", entry.name),
            ],
        )?
        .ok_or_else(|| blocked(INVALID))?;
    let value = raw
        .strip_suffix('\0')
        .filter(|s| !s.is_empty() && !s.contains('\0') && s.trim() == *s)
        .ok_or_else(|| blocked(INVALID))?;
    let source = git.validate_submodule_source(&git.resolve_submodule_source(root, value)?)?;
    if !r.source.is_empty() && r.source != source {
        return Err(blocked(CHANGED));
    }
    let clone_token = git.preview_declared_clone(root, &path, &source)?;
    let request = SubmoduleLifecycleRequest {
        source,
        ..r.clone()
    };
    if super::lifecycle::bytes(&file, 65536)?.as_ref() != Some(&manifest) {
        return Err(blocked(CHANGED));
    }
    let token = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&(&request, &entry.name, &state, &manifest, &clone_token))
                .map_err(|_| blocked(INVALID))?
        )
    );
    Ok((
        SubmoduleLifecyclePreview {
            request,
            branch: status.branch,
            child_head: None,
            download: true,
            registration_name: Some(entry.name),
            manifest_before: None,
            manifest_after: None,
            // A failed download only leaves files at the selected destination.
            recovery_dir: NativePath::new(&root.join(path)),
            token,
            blocked_reason: None,
        },
        clone_token,
    ))
}

pub(super) fn preview(
    git: &GitCli,
    root: &Path,
    r: &SubmoduleLifecycleRequest,
) -> Result<SubmoduleLifecyclePreview> {
    Ok(plan(git, root, r)?.0)
}

pub(super) fn apply(
    git: &GitCli,
    root: &Path,
    r: &SubmoduleLifecycleRequest,
    token: &str,
) -> Result<()> {
    let (p, clone_token) = plan(git, root, r)?;
    if p.token != token || r.source != p.request.source {
        return Err(AppError::new("stale_preview", CHANGED));
    }
    let path = Path::new(&r.path);
    git.clone_declared_child(root,path,&p.request.source,&clone_token)
        .map_err(|e|AppError::new("operation_unknown",format!("{} Inspect the download in {} before retrying. Parent staging was not changed.",e.message,r.path)))?;
    if git.status(&checked_child(root, path)?)?.head.is_none() {
        return Err(blocked("The child checkout needs an existing commit."));
    }
    Ok(())
}
