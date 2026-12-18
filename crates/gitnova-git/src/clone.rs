use crate::{progress::emit, working::run_clone, GitCli, RepositoryReader};
use gitnova_domain::*;
use sha2::{Digest, Sha256};
use std::{ffi::OsString, fs, path::Path};

pub(crate) fn validate_clone_source(value: &str) -> Result<String> {
    if value.is_empty()
        || value.len() > 8192
        || value.chars().any(char::is_control)
        || value.starts_with('-')
    {
        return Err(AppError::new(
            "clone_source",
            "Enter a standard Git URL or an absolute local repository path.",
        ));
    }
    if Path::new(value).is_absolute() {
        let path = fs::canonicalize(value)?;
        if !path.is_dir() {
            return Err(AppError::new(
                "clone_source",
                "Local clone source must be a repository directory.",
            ));
        }
        return crate::process::git_path(&path)?.into_string().map_err(|_| {
            AppError::new(
                "clone_source",
                "Enter a source path representable as UTF-8.",
            )
        });
    }
    if value.chars().any(char::is_whitespace) || value.contains(['?', '#']) || value.contains("::")
    {
        return Err(AppError::new("clone_source", "Use a credential helper or SSH agent; embedded credentials, query strings and custom transports are unsupported."));
    }
    if let Some((scheme, rest)) = value.split_once("://") {
        if !["https", "http", "ssh", "git", "file"].contains(&scheme) || rest.is_empty() {
            return Err(AppError::new(
                "clone_source",
                "Enter a standard Git URL or an absolute local repository path.",
            ));
        }
        let authority = rest.split('/').next().unwrap_or("");
        if let Some((user, _)) = authority.rsplit_once('@') {
            if scheme != "ssh" || user.contains(':') || user.is_empty() {
                return Err(AppError::new("clone_source", "Use a credential helper or SSH agent; embedded credentials, query strings and custom transports are unsupported."));
            }
        }
        return Ok(value.into());
    }
    // scp-style SSH source, such as git@host:group/repository.git.
    if let Some((host, path)) = value.split_once(':') {
        if !host.is_empty() && !host.contains('/') && !host.starts_with('-') && !path.is_empty() {
            return Ok(value.into());
        }
    }
    Err(AppError::new(
        "clone_source",
        "Enter a standard Git URL or an absolute local repository path.",
    ))
}

impl GitCli {
    fn effective_clone_source(&self, value: &str) -> Result<String> {
        let source = validate_clone_source(value)?;
        let sandbox = tempfile::tempdir()?;
        // --get-url is configuration-only; previews never contact the source.
        let effective = self.text(sandbox.path(), &["ls-remote", "--get-url", "--", &source])?;
        let effective = validate_clone_source(effective.trim_end_matches('\n'))?;
        let resolved = self.text(
            sandbox.path(),
            &["ls-remote", "--get-url", "--", &effective],
        )?;
        if resolved.trim_end_matches('\n') != effective {
            return Err(AppError::new(
                "clone_source",
                "Chained URL rewrites require manual inspection before cloning.",
            ));
        }
        Ok(effective)
    }
    pub fn preview_clone(&self, request: &CloneRequest) -> Result<ClonePreview> {
        let source = self.effective_clone_source(request.source.trim())?;
        let destination = Path::new(&request.destination);
        if request.destination.len() > 8192
            || !destination.is_absolute()
            || destination
                .components()
                .any(|part| matches!(part, std::path::Component::ParentDir))
        {
            return Err(AppError::new(
                "clone_destination",
                "Choose an absolute path for a new clone folder.",
            ));
        }
        let name = destination
            .file_name()
            .filter(|name| !name.eq_ignore_ascii_case(std::ffi::OsStr::new(".git")))
            .ok_or_else(|| {
                AppError::new(
                    "clone_destination",
                    "Choose a new repository folder, not a root or .git directory.",
                )
            })?;
        let parent = fs::canonicalize(destination.parent().ok_or_else(|| {
            AppError::new(
                "clone_destination",
                "The clone parent folder must already exist.",
            )
        })?)?;
        let metadata = fs::metadata(&parent)?;
        if !metadata.is_dir() {
            return Err(AppError::new(
                "clone_destination",
                "The clone parent folder must already exist.",
            ));
        }
        let destination = parent.join(name);
        match fs::symlink_metadata(&destination) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
            Err(error) => return Err(error.into()),
            Ok(_) => return Err(AppError::new("clone_destination", "Clone destination already exists. Choose a new folder; existing content will not be overwritten.")),
        }
        #[cfg(unix)]
        let identity = {
            use std::os::unix::fs::MetadataExt;
            format!("{}:{}", metadata.dev(), metadata.ino())
        };
        #[cfg(not(unix))]
        let identity = crate::file_identity::directory(&parent)?;
        let destination = NativePath::new(&destination);
        let request = CloneRequest {
            workspace_id: request.workspace_id.clone(),
            source,
            destination: request.destination.clone(),
        };
        let token = format!(
            "{:x}",
            Sha256::digest(
                format!(
                    "clone-v1\0{}\0{}\0{}\0{}",
                    request.workspace_id, request.source, destination.hex, identity
                )
                .as_bytes()
            )
        );
        Ok(ClonePreview {
            version: 1,
            request,
            destination,
            token,
        })
    }
    pub fn clone_repository(&self, request: &CloneRequest, token: &str) -> Result<()> {
        let preview = self.preview_clone(request)?;
        if preview.token != token {
            return Err(AppError::new(
                "stale_preview",
                "Clone source, destination or parent changed. Review again.",
            ));
        }
        let destination = preview.destination.to_path()?;
        // Exclusive reservation: never adopt an existing directory, even if empty.
        fs::create_dir(&destination)?;
        self.clone_into(destination, preview.request.source)
    }

    fn clone_into(&self, destination: std::path::PathBuf, source: String) -> Result<()> {
        let sandbox = tempfile::tempdir()?;
        let empty_template = sandbox.path().join("empty-template");
        fs::create_dir(&empty_template)?;
        emit("cloning", 0, 0, "steps");
        let mut args: Vec<OsString> = [
            "-c",
            "core.hooksPath=",
            "-c",
            "gc.auto=0",
            "-c",
            "maintenance.auto=false",
            "-c",
            "pack.threads=1",
            "-c",
            "index.threads=1",
            "clone",
            "--no-local",
            "--no-recurse-submodules",
            "--origin",
            "origin",
        ]
        .into_iter()
        .map(OsString::from)
        .collect();
        // Absolute empty hook/template directories override configured templates for this command only.
        let empty_template_arg = crate::process::git_path(&empty_template)?;
        let mut hooks = OsString::from("core.hooksPath=");
        hooks.push(&empty_template_arg);
        args[1] = hooks;
        let mut template = OsString::from("--template=");
        template.push(empty_template_arg);
        args.push(template);
        args.extend([
            "--".into(),
            source.into(),
            crate::process::git_path(&destination)?,
        ]);
        run_clone(sandbox.path(), &args)?;
        emit("verifying-clone", 0, 0, "steps");
        let discovered = self.discover(&destination)?;
        if discovered.root.as_deref() != Some(destination.as_path()) {
            return Err(AppError::new(
                "clone_result",
                "Clone result needs inspection before opening it.",
            ));
        }
        Ok(())
    }
}

fn occupied() -> AppError {
    AppError::new(
        "clone_destination",
        "The destination contains files or another repository. Inspect it before continuing.",
    )
}

// A declared child may need intermediate folders or an existing empty leaf.
// Never relax the exclusive destination requirement for ordinary Clone.
impl GitCli {
    pub fn preview_declared_clone(
        &self,
        root: &Path,
        relative: &Path,
        source: &str,
    ) -> Result<String> {
        let relative = crate::working::relative(&NativePath::new(relative))?;
        let source = validate_clone_source(source)?;
        if self.effective_clone_source(&source)? != source {
            return Err(AppError::new(
                "clone_source",
                "A URL rewrite changes this source. Review your Git configuration first.",
            ));
        }
        let root = fs::canonicalize(root)?;
        let mut current = root.clone();
        let destination = root.join(&relative);
        let mut hash = Sha256::new();
        hash.update(NativePath::new(&destination).hex);
        hash.update([0]);
        hash.update(source.as_bytes());
        for component in relative.components() {
            current.push(component);
            let metadata = match fs::symlink_metadata(&current) {
                Ok(m) if m.is_dir() && !m.file_type().is_symlink() => m,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
                Err(e) => return Err(e.into()),
                _ => return Err(occupied()),
            };
            if fs::canonicalize(&current)? != current
                || fs::symlink_metadata(current.join(".git")).is_ok()
                || (current == destination && fs::read_dir(&current)?.next().is_some())
            {
                return Err(occupied());
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                hash.update(metadata.dev().to_be_bytes());
                hash.update(metadata.ino().to_be_bytes());
            }
            #[cfg(not(unix))]
            {
                let _ = metadata;
                hash.update(crate::file_identity::directory(&current)?);
            }
        }
        Ok(format!("{:x}", hash.finalize()))
    }

    pub fn clone_declared_child(
        &self,
        root: &Path,
        relative: &Path,
        source: &str,
        token: &str,
    ) -> Result<()> {
        if self.preview_declared_clone(root, relative, source)? != token {
            return Err(AppError::new(
                "stale_preview",
                "The submodule declaration changed. Refresh and review again.",
            ));
        }
        let mut dest = fs::canonicalize(root)?;
        for component in relative.components() {
            dest.push(component);
            match fs::symlink_metadata(&dest) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => fs::create_dir(&dest)?,
                Ok(meta)
                    if meta.is_dir()
                        && !meta.file_type().is_symlink()
                        && fs::canonicalize(&dest)? == dest =>
                {
                    ()
                }
                _ => return Err(occupied()),
            }
        }
        if fs::read_dir(&dest)?.next().is_some() {
            return Err(occupied());
        }
        self.clone_into(dest, source.to_owned())
    }
}
