//! Coupled manifest/gitlink index transaction; checkout files are never changed.
use super::*;
use std::collections::BTreeMap;
fn error(s: &str) -> AppError {
    AppError::new("submodule_registration_index", s)
}
fn entry(
    git: &GitCli,
    root: &Path,
    tree: Option<&str>,
    path: &Path,
) -> Result<Option<(String, String)>> {
    let Some(tree) = tree else { return Ok(None) };
    let raw = git
        .read(
            root,
            &[
                "--literal-pathspecs".as_ref(),
                "ls-tree".as_ref(),
                "-z".as_ref(),
                tree.as_ref(),
                "--".as_ref(),
                path.as_os_str(),
            ],
            65536,
        )?
        .bytes;
    if raw.is_empty() {
        return Ok(None);
    }
    if raw.iter().filter(|b| **b == 0).count() != 1 {
        return Err(error("Select one exact registration path."));
    }
    let header = raw.split(|b| *b == b'\t').next().unwrap_or_default();
    let fields = header.split(|b| *b == b' ').collect::<Vec<_>>();
    if fields.len() != 3 {
        return Err(error("Invalid registration tree entry."));
    }
    let mode = std::str::from_utf8(fields[0]).map_err(|_| error("Invalid registration mode."))?;
    let oid =
        std::str::from_utf8(fields[2]).map_err(|_| error("Invalid registration revision."))?;
    crate::validate_oid(oid)?;
    Ok(Some((mode.into(), oid.into())))
}
fn manifest(git: &GitCli, root: &Path, bytes: &[u8]) -> Result<BTreeMap<String, String>> {
    let raw = git
        .read_input(
            root,
            &[
                "config".as_ref(),
                "--no-includes".as_ref(),
                "--null".as_ref(),
                "--file".as_ref(),
                "-".as_ref(),
                "--list".as_ref(),
            ],
            bytes,
            131072,
        )?
        .bytes;
    let mut entries = BTreeMap::new();
    for field in raw.split(|b| *b == 0).filter(|f| !f.is_empty()) {
        let at = field
            .iter()
            .position(|b| *b == b'\n')
            .ok_or_else(|| error("Invalid submodule manifest entry."))?;
        let key = std::str::from_utf8(&field[..at])
            .map_err(|_| error("Registration manifest must be UTF-8."))?
            .to_owned();
        let value = std::str::from_utf8(&field[at + 1..])
            .map_err(|_| error("Registration manifest must be UTF-8."))?
            .to_owned();
        if !key.starts_with("submodule.") || entries.insert(key, value).is_some() {
            return Err(error(
                "Duplicate or non-submodule manifest settings need manual review.",
            ));
        }
    }
    Ok(entries)
}
fn section(map: &BTreeMap<String, String>, path: &str) -> Result<Option<String>> {
    let names = map
        .iter()
        .filter(|(k, v)| k.ends_with(".path") && *v == path)
        .map(|(k, _)| k[..k.len() - ".path".len()].to_owned())
        .collect::<Vec<_>>();
    if names.len() > 1 {
        return Err(error(
            "Ambiguous submodule manifest paths need manual review.",
        ));
    }
    Ok(names.into_iter().next())
}
fn without(map: &BTreeMap<String, String>, name: Option<&str>) -> BTreeMap<String, String> {
    map.iter()
        .filter(|(k, _)| k.rsplit_once('.').map(|(section, _)| section) != name)
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}
// A declaration can precede its first gitlink. When other declarations
// change, compare only this exact section (section names may contain dots).
fn unchanged_section(
    old: &BTreeMap<String, String>,
    new: &BTreeMap<String, String>,
    name: &str,
) -> bool {
    let selected = |(key, _): &(&String, &String)| {
        key.rsplit_once('.')
            .is_some_and(|(section, _)| section == name)
    };
    old.iter().filter(selected).eq(new.iter().filter(selected))
}
impl GitCli {
    pub fn preview_registration_index(
        &self,
        root: &Path,
        r: &SubmoduleLifecycleRequest,
    ) -> Result<SubmoduleLifecyclePreview> {
        if !["stage", "unstage"].contains(&r.kind.as_str())
            || !r.source.is_empty()
            || r.id.len() != 32
            || !r.id.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(error(
                "Choose Stage or Unstage registration and review again.",
            ));
        }
        let path = relative(&NativePath::new(Path::new(&r.path)))?;
        if r.path.len() > 512
            || r.path.chars().any(char::is_control)
            || path == Path::new(".gitmodules")
        {
            return Err(error(
                "Choose a regular relative submodule registration path.",
            ));
        }
        if fs::symlink_metadata(root.join(&path)).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(error(
                "Submodule paths through symbolic links need manual inspection.",
            ));
        }
        file_digest(root, &path).or_else(|e| {
            if e.code == "unsupported_write" {
                Ok(String::new())
            } else {
                Err(e)
            }
        })?;
        let (d, state) = self.write_state(root)?;
        let status = self.status(root)?;
        let head = entry(self, root, status.head.as_deref(), &path)?;
        if head.as_ref().is_some_and(|(m, _)| m != "160000") {
            return Err(error("This HEAD path is not a submodule registration."));
        }
        let baseline = entry(self, root, status.head.as_deref(), Path::new(".gitmodules"))?;
        let before = if let Some((mode, oid)) = baseline {
            if !matches!(mode.as_str(), "100644" | "100755") {
                return Err(error("Manifest must be a regular file."));
            }
            self.read(
                root,
                &["cat-file".as_ref(), "blob".as_ref(), oid.as_ref()],
                65536,
            )?
            .bytes
        } else {
            vec![]
        };
        let after = match fs::symlink_metadata(root.join(".gitmodules")) {
            Ok(m) if m.is_file() && !m.file_type().is_symlink() => {
                read_bounded(&root.join(".gitmodules"), 65536)?
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
            _ => return Err(error("Manifest must be a regular file.")),
        };
        let old = manifest(self, root, &before)?;
        let new = manifest(self, root, &after)?;
        let old_section = section(&old, &r.path)?;
        let new_section = section(&new, &r.path)?;
        let addition = head.is_none()
            && new_section.is_some()
            && old_section
                .as_deref()
                .is_none_or(|name| unchanged_section(&old, &new, name));
        let removal = head.is_some() && old_section.is_some() && new_section.is_none();
        let pointer_only =
            r.kind == "unstage" && head.is_some() && old_section.is_some() && old == new;
        if !addition && !removal && !pointer_only {
            return Err(error("Choose a pending registration addition or removal. Existing pointers use pointer review."));
        }
        let changes = self.working_changes(root)?;
        if changes.files.iter().any(|f| {
            f.index_status == "U"
                || f.worktree_status == "U"
                || matches!(
                    (f.index_status.as_str(), f.worktree_status.as_str()),
                    ("A", "A") | ("D", "D")
                )
        }) {
            return Err(error(
                "Resolve index conflicts before changing registration staging.",
            ));
        }
        let mut registration_name = None;
        let mut target = None;
        let mut child = None;
        let checkout = root.join(&path);
        if addition && (r.kind == "stage" || checkout.join(".git").exists()) {
            let discovered = self.discover(&checkout)?;
            if discovered.root.as_ref() != Some(&checkout.canonicalize()?)
                || discovered.common_dir == d.common_dir
            {
                return Err(error(
                    "The registration child identity changed. Inspect before staging.",
                ));
            }
            let child_status = self.status(&checkout)?;
            target = child_status.head.clone();
            if target.is_none() {
                return Err(error(
                    "The child needs a committed revision before registration staging.",
                ));
            }
            if r.kind == "stage" {
                let mismatch =
                    || error("The child origin must match its .gitmodules URL before staging.");
                let name = new_section.as_deref().ok_or_else(mismatch)?;
                let url = new.get(&format!("{name}.url")).ok_or_else(mismatch)?;
                let resolved = self.resolve_submodule_source(root, url)?;
                let origin = self
                    .text(&checkout, &["remote", "get-url", "--all", "origin"])
                    .map_err(|_| mismatch())?;
                if origin.lines().count() != 1
                    || self.validate_submodule_source(origin.trim_end_matches('\n'))?
                        != self.validate_submodule_source(&resolved)?
                {
                    return Err(mismatch());
                }
                if self
                    .optional_text(
                        root,
                        &["config", "--local", "--get", &format!("{name}.url")],
                    )?
                    .is_none()
                {
                    let logical_name = name
                        .strip_prefix("submodule.")
                        .filter(|n| !n.is_empty())
                        .ok_or_else(mismatch)?;
                    relative(&NativePath::new(Path::new(logical_name)))?;
                    registration_name = Some(logical_name.to_owned());
                }
            }
            child = Some((
                self.head_index_snapshot(&checkout)?,
                digest(&self.config_snapshot(&checkout)?),
            ));
        }
        let index = self
            .read(
                root,
                &[
                    "--literal-pathspecs".as_ref(),
                    "ls-files".as_ref(),
                    "--stage".as_ref(),
                    "-z".as_ref(),
                    "--".as_ref(),
                    path.as_os_str(),
                    ".gitmodules".as_ref(),
                ],
                131072,
            )?
            .bytes;
        let mut indexed_manifest = vec![];
        let mut indexed_pointer = false;
        for record in index.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            let tab = record
                .iter()
                .position(|b| *b == b'\t')
                .ok_or_else(|| error("Invalid registration index entry."))?;
            let fields = record[..tab].split(|b| *b == b' ').collect::<Vec<_>>();
            if fields.len() != 3 || fields[2] != b"0" {
                return Err(error("Resolve registration index conflicts first."));
            }
            if &record[tab + 1..] == b".gitmodules" {
                if !matches!(fields[0], b"100644" | b"100755") {
                    return Err(error("Manifest must be a regular file."));
                }
                let oid = std::str::from_utf8(fields[1])
                    .map_err(|_| error("Invalid registration revision."))?;
                crate::validate_oid(oid)?;
                indexed_manifest = self
                    .read(
                        root,
                        &["cat-file".as_ref(), "blob".as_ref(), oid.as_ref()],
                        65536,
                    )?
                    .bytes;
            } else if fields[0] != b"160000" || path_from_bytes(record[tab + 1..].to_vec())? != path
            {
                return Err(error("The index path is not a submodule registration."));
            } else {
                indexed_pointer = true;
            }
        }
        let indexed = manifest(self, root, &indexed_manifest)?;
        let indexed_section = section(&indexed, &r.path)?;
        if pointer_only && (indexed_pointer || indexed_manifest != before) {
            return Err(error("Choose a pending registration addition or removal. Existing pointers use pointer review."));
        }
        let other_changes =
            without(&old, old_section.as_deref()) != without(&new, new_section.as_deref());
        // Keep a pre-existing manifest in the index. Only a single paired
        // registration addition may unstage the manifest with its gitlink.
        let keep_manifest = addition
            && indexed_manifest == after
            && (r.kind == "stage" || old_section.is_some() || other_changes);
        if addition
            && (old_section.is_some() || indexed_section.is_some())
            && indexed_manifest != after
        {
            return Err(error(
                "Review the staged and working .gitmodules changes before staging this child.",
            ));
        }
        if !keep_manifest && other_changes {
            return Err(error("Stage .gitmodules separately before registering this child. Other declarations must be reviewed first."));
        }
        if !keep_manifest
            && without(&indexed, indexed_section.as_deref())
                != without(&old, old_section.as_deref())
        {
            return Err(error(
                "Other staged manifest changes must be reviewed separately.",
            ));
        }
        let index_manifest = self
            .read(
                root,
                &[
                    "--literal-pathspecs".as_ref(),
                    "ls-files".as_ref(),
                    "-v".as_ref(),
                    "-z".as_ref(),
                    "--".as_ref(),
                    path.as_os_str(),
                    ".gitmodules".as_ref(),
                ],
                65536,
            )?
            .bytes;
        if index_manifest
            .split(|b| *b == 0)
            .filter(|v| !v.is_empty())
            .any(|v| v.first() != Some(&b'H'))
        {
            return Err(error("Hidden registration index flags need manual review."));
        }
        let staged = changes.files.iter().any(|f| {
            f.staged
                && (f.path == NativePath::new(&path)
                    || (!keep_manifest && f.path == NativePath::new(Path::new(".gitmodules"))))
        });
        let blocked =
            (r.kind == "unstage" && !staged).then(|| "This registration is not staged.".into());
        let token = digest(
            &serde_json::to_vec(&(
                r,
                &state,
                &before,
                &after,
                &target,
                &registration_name,
                &child,
                &index,
                self.config_snapshot(root)?,
            ))
            .map_err(|e| error(&e.to_string()))?,
        );
        let recovery_dir = NativePath::new(
            &d.git_dir
                .join(format!("gitnova-submodule-registration-{}", r.id)),
        );
        let blocked = if recovery_dir.to_path()?.exists() {
            Some("This registration change has a recovery record. Inspect its previous result before retrying.".into())
        } else {
            blocked
        };
        let next_manifest = if r.kind == "stage" || keep_manifest {
            after
        } else {
            before
        };
        let (manifest_before, manifest_after) = if indexed_manifest == next_manifest {
            (None, None)
        } else {
            let as_text = |data| {
                String::from_utf8(data).map_err(|_| error("Registration manifest must be UTF-8."))
            };
            (
                Some(as_text(indexed_manifest)?),
                Some(as_text(next_manifest)?),
            )
        };
        Ok(SubmoduleLifecyclePreview {
            request: r.clone(),
            branch: status.branch,
            child_head: target,
            download: false,
            registration_name,
            recovery_dir,
            token,
            blocked_reason: blocked,
            manifest_before,
            manifest_after,
        })
    }
    pub fn change_registration_index(
        &self,
        root: &Path,
        r: &SubmoduleLifecycleRequest,
        token: &str,
    ) -> Result<()> {
        let p = self.preview_registration_index(root, r)?;
        if p.token != token {
            return Err(error("Registration staging changed. Review again."));
        }
        if let Some(reason) = p.blocked_reason {
            return Err(error(&reason));
        }
        let (d, state) = self.write_state(root)?;
        let mut lock = OperationLock::acquire(d.git_dir.join("index.lock"))?;
        let original = index_bytes(&d.git_dir)?;
        let temporary = tempfile::NamedTempFile::new_in(&d.git_dir)?.into_temp_path();
        if original.is_empty() {
            fs::remove_file(&temporary)?;
        } else {
            fs::write(&temporary, &original)?;
        }
        let path = relative(&NativePath::new(Path::new(&r.path)))?;
        let change_manifest = p.manifest_before != p.manifest_after;
        if r.kind == "unstage" {
            let args = if self.status(root)?.head.is_some() {
                &["reset", "-q", "HEAD", "--"][..]
            } else {
                &["update-index", "--force-remove", "--"][..]
            };
            let mut args: Vec<OsString> = args.iter().map(OsString::from).collect();
            if change_manifest {
                args.push(".gitmodules".into());
            }
            args.push(path.into_os_string());
            run_git_write(root, &args, Some(&temporary), Some(""), None)?;
        } else {
            if change_manifest {
                run_git_write(
                    root,
                    &["add".into(), "--".into(), ".gitmodules".into()],
                    Some(&temporary),
                    Some(""),
                    None,
                )?;
            }
            let mut input = if let Some(oid) = &p.child_head {
                format!("160000 {oid}\t").into_bytes()
            } else {
                format!(
                    "0 {}\t",
                    "0".repeat(if d.object_format == "sha256" { 64 } else { 40 })
                )
                .into_bytes()
            };
            #[cfg(unix)]
            {
                use std::os::unix::ffi::OsStrExt;
                input.extend(path.as_os_str().as_bytes());
            }
            #[cfg(windows)]
            {
                input.extend(r.path.as_bytes());
            }
            input.push(0);
            run_git_write(
                root,
                &["update-index".into(), "-z".into(), "--index-info".into()],
                Some(&temporary),
                Some(""),
                Some(&input),
            )?;
        }
        if self.write_state(root)?.1 != state
            || self.preview_registration_index(root, r)?.token != token
        {
            return Err(error(
                "Registration changed during index preparation. Original staging preserved.",
            ));
        }
        let recovery = p.recovery_dir.to_path()?;
        fs::create_dir(&recovery)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&recovery, fs::Permissions::from_mode(0o700))?;
        }
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut backup = options.open(recovery.join("index"))?;
        backup.write_all(&original)?;
        backup.sync_all()?;
        if self.write_state(root)?.1 != state {
            return Err(error(
                "Parent changed while saving index recovery. Original staging preserved.",
            ));
        }
        let prepared = read_bounded(&temporary, INDEX_LIMIT)?;
        lock.publish(&d.git_dir.join("index"), &prepared, None)?;
        Ok(())
    }
}

impl GitCli {
    // Commit/amend admit paired registration additions/removals, not arbitrary
    // gitlinks that happen to have the same porcelain status. Read staged data,
    // never the working .gitmodules, and never execute includes or hooks here.
    pub(super) fn validate_registration_commit(
        &self,
        root: &Path,
        files: &[ChangedFile],
    ) -> Result<()> {
        let links = files
            .iter()
            .filter(|f| {
                f.staged
                    && matches!(f.index_status.as_str(), "A" | "D")
                    && f.blocked_reason.as_deref()
                        == Some("Submodule pointer writes need a separate reviewed workflow")
            })
            .collect::<Vec<_>>();
        if links.is_empty() {
            return Ok(());
        }
        let blocked = || {
            AppError::new(
                "unsupported_write",
                "Review the paired submodule registration and staged manifest before committing.",
            )
        };
        let head = self.status(root)?.head;
        let old = match entry(self, root, head.as_deref(), Path::new(".gitmodules"))? {
            Some((mode, oid)) if mode == "100644" || mode == "100755" => {
                self.read(
                    root,
                    &["cat-file".as_ref(), "blob".as_ref(), oid.as_ref()],
                    65536,
                )?
                .bytes
            }
            None => Vec::new(),
            _ => return Err(blocked()),
        };
        let raw = self
            .read(
                root,
                &[
                    "--literal-pathspecs".as_ref(),
                    "ls-files".as_ref(),
                    "--stage".as_ref(),
                    "-z".as_ref(),
                    "--".as_ref(),
                    ".gitmodules".as_ref(),
                ],
                65536,
            )?
            .bytes;
        let records = raw
            .split(|b| *b == 0)
            .filter(|v| !v.is_empty())
            .collect::<Vec<_>>();
        let new = if records.is_empty() {
            Vec::new()
        } else {
            if records.len() != 1 {
                return Err(blocked());
            }
            let fields = records[0]
                .split(|b| *b == b'\t')
                .next()
                .unwrap_or_default()
                .split(|b| *b == b' ')
                .collect::<Vec<_>>();
            if fields.len() != 3
                || ![b"100644".as_slice(), b"100755".as_slice()].contains(&fields[0])
                || fields[2] != b"0"
            {
                return Err(blocked());
            }
            let oid = std::str::from_utf8(fields[1]).map_err(|_| blocked())?;
            crate::validate_oid(oid)?;
            self.read(
                root,
                &["cat-file".as_ref(), "blob".as_ref(), oid.as_ref()],
                65536,
            )?
            .bytes
        };
        let old = manifest(self, root, &old)?;
        let new = manifest(self, root, &new)?;
        for f in links {
            let path = f.path.to_path()?;
            let path = path.to_str().ok_or_else(blocked)?;
            let a = section(&old, path)?;
            let b = section(&new, path)?;
            let registered = |map: &BTreeMap<String, String>, name: &Option<String>| {
                name.as_ref()
                    .is_some_and(|n| map.get(&format!("{n}.url")).is_some_and(|v| !v.is_empty()))
            };
            if !(f.index_status == "A"
                && registered(&new, &b)
                && a.as_deref()
                    .is_none_or(|name| unchanged_section(&old, &new, name))
                || f.index_status == "D" && registered(&old, &a) && b.is_none())
            {
                return Err(blocked());
            }
        }
        Ok(())
    }
}
