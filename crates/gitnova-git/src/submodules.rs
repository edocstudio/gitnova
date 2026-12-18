//! Native operations only; no custom submodule update strategy is used.
use crate::{
    working::{run_fetch, run_offline_write},
    GitCli, StatusReader,
};
use gitnova_domain::*;
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
};
fn source_error(message: &str) -> AppError {
    AppError::new("submodule_sync", message)
}
impl GitCli {
    pub fn submodule_remote(&self, child: &Path) -> Result<String> {
        if let Some(branch) = self.status(child)?.branch {
            if let Some(remote) = self.optional_text(
                child,
                &["config", "--get", &format!("branch.{branch}.remote")],
            )? {
                if remote == "." {
                    return Err(source_error("This submodule tracks a local remote. Inspect its remote configuration before synchronizing URLs."));
                }
                return Ok(remote);
            }
        }
        Ok("origin".into())
    }
    // Resolve only ordinary absolute sources. Native sync remains the writer; its
    // postconditions must compare raw values, never redacted presentation strings.
    pub fn resolve_submodule_source(&self, parent: &Path, configured: &str) -> Result<String> {
        if !configured.starts_with("../") && !configured.starts_with("./") {
            self.validate_submodule_source(configured)?;
            return Ok(configured.into());
        }
        if configured.contains(['\\', '?', '#']) || configured.chars().any(char::is_control) {
            return Err(source_error(
                "Unsupported relative submodule URL. Inspect the source with Git.",
            ));
        }
        let remote = self.submodule_remote(parent)?;
        let base = match self.optional_text(
            parent,
            &["config", "--get", &format!("remote.{remote}.url")],
        )? {
            Some(url) => url,
            None => self
                .text(parent, &["rev-parse", "--show-toplevel"])?
                .trim_end_matches('\n')
                .into(),
        };
        self.validate_submodule_source(&base)?;
        let (prefix, path) = if let Some((scheme, rest)) = base.split_once("://") {
            let (authority, path) = rest.split_once('/').ok_or_else(|| {
                source_error("The parent remote needs an absolute repository path.")
            })?;
            (format!("{scheme}://{authority}/"), path.to_string())
        } else if Path::new(&base).is_absolute() {
            // Git resolves URL components lexically; canonicalizing here would
            // change a symlink/alias spelling and falsely report a partial sync.
            let mut destination = PathBuf::from(&base);
            for part in configured.split('/') {
                match part {
                    "." => (),
                    ".." => {
                        if !destination.pop() {
                            return Err(source_error(
                                "Relative submodule URL escapes its local root.",
                            ));
                        }
                    }
                    "" => {
                        return Err(source_error(
                            "Empty relative URL components need manual inspection.",
                        ))
                    }
                    value => destination.push(value),
                }
            }
            let value = destination
                .to_str()
                .ok_or_else(|| source_error("The source path is not UTF-8."))?;
            #[cfg(windows)]
            let value = value.replace('\\', "/");
            #[cfg(not(windows))]
            let value = value.to_owned();
            self.validate_submodule_source(&value)?;
            return Ok(value);
        } else if let Some((host, path)) = base.split_once(':') {
            if host.contains('/') || path.starts_with('/') {
                return Err(source_error(
                    "This relative SSH URL needs manual inspection.",
                ));
            }
            (format!("{host}:"), path.to_string())
        } else {
            return Err(source_error(
                "Relative submodule URLs require an absolute parent remote.",
            ));
        };
        let mut parts = path
            .trim_end_matches('/')
            .split('/')
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if parts
            .iter()
            .any(|part| part.is_empty() || part == "." || part == "..")
        {
            return Err(source_error(
                "The parent remote path needs manual normalization.",
            ));
        }
        for part in configured.split('/') {
            match part {
                "." => (),
                ".." => {
                    if parts.pop().is_none() {
                        return Err(source_error(
                            "Relative submodule URL escapes its remote root.",
                        ));
                    }
                }
                "" => {
                    return Err(source_error(
                        "Empty relative URL components need manual inspection.",
                    ))
                }
                value => parts.push(value.into()),
            }
        }
        let value = format!("{prefix}{}", parts.join("/"));
        self.validate_submodule_source(&value)?;
        Ok(value)
    }
}

pub trait SubmoduleWriter {
    fn initialize_recorded(&self, parent: &Path, relative: &Path, source: &str) -> Result<()>;
    fn restore_recorded(&self, child: &Path, oid: &str) -> Result<()>;
}
impl SubmoduleWriter for GitCli {
    fn initialize_recorded(&self, parent: &Path, relative: &Path, source: &str) -> Result<()> {
        self.validate_submodule_source(source)?;
        let mut args: Vec<OsString> = [
            "-c",
            "submodule.recurse=false",
            "-c",
            "fetch.recurseSubmodules=false",
            "submodule",
            "update",
            "--init",
            "--checkout",
            "--no-recommend-shallow",
            "--jobs=1",
            "--",
        ]
        .iter()
        .map(OsString::from)
        .collect();
        args.push(relative.as_os_str().into());
        args.splice(
            0..0,
            [
                OsString::from("-c"),
                OsString::from(format!("gitnova.credentialTarget={source}")),
            ],
        );
        run_fetch(parent, &args)
    }
    fn restore_recorded(&self, child: &Path, oid: &str) -> Result<()> {
        crate::validate_oid(oid)?;
        let args: Vec<OsString> = [
            "switch",
            "--detach",
            "--no-guess",
            "--no-recurse-submodules",
            "--no-overwrite-ignore",
            oid,
        ]
        .iter()
        .map(OsString::from)
        .collect();
        run_offline_write(child, &args)
    }
}

impl GitCli {
    /// Restore a reviewed retained object store without contacting any remote.
    pub fn recover_recorded_submodule(&self, parent: &Path, relative: &Path) -> Result<()> {
        crate::working::relative(&NativePath::new(relative))?;
        run_offline_write(
            parent,
            &[
                "-c".into(),
                "submodule.recurse=false".into(),
                "-c".into(),
                "fetch.recurseSubmodules=false".into(),
                "submodule".into(),
                "update".into(),
                "--init".into(),
                "--checkout".into(),
                "--no-fetch".into(),
                "--jobs=1".into(),
                "--".into(),
                relative.as_os_str().into(),
            ],
        )
    }

    pub fn acquire_retained_submodule_operation(
        &self,
        admin: &Path,
    ) -> Result<crate::working::OperationLock> {
        crate::working::OperationLock::acquire(admin.join("gitnova-operation.lock"))
    }

    pub fn validate_submodule_source(&self, value: &str) -> Result<String> {
        crate::clone::validate_clone_source(value)
    }
    pub fn synchronize_submodule_urls(&self, root: &Path, path: &Path) -> Result<()> {
        crate::working::relative(&NativePath::new(path))?;
        crate::working::run_offline_write(
            root,
            &[
                "submodule".into(),
                "sync".into(),
                "--".into(),
                path.as_os_str().into(),
            ],
        )
    }
}

impl GitCli {
    /// Activate only the reviewed gitlink. No checkout, fetch, or recursive update.
    pub fn initialize_staged_registration(&self, root: &Path, path: &Path) -> Result<()> {
        crate::working::relative(&NativePath::new(path))?;
        run_offline_write(
            root,
            &[
                "-c".into(),
                "submodule.recurse=false".into(),
                "submodule".into(),
                "init".into(),
                "--".into(),
                path.as_os_str().into(),
            ],
        )
    }

    pub fn add_submodule_registration(
        &self,
        root: &Path,
        source: &str,
        path: &Path,
        name: Option<&str>,
    ) -> Result<()> {
        self.validate_submodule_source(source)?;
        crate::working::relative(&NativePath::new(path))?;
        let mut args: Vec<OsString> = vec![
            "-c".into(),
            "submodule.recurse=false".into(),
            "-c".into(),
            "fetch.recurseSubmodules=false".into(),
            "-c".into(),
            "init.templateDir=".into(),
            "-c".into(),
            format!("gitnova.credentialTarget={source}").into(),
            "submodule".into(),
            "add".into(),
        ];
        if let Some(name) = name {
            args.extend(["--name".into(), name.into()]);
        }
        args.extend(["--".into(), source.into(), path.as_os_str().into()]);
        run_fetch(root, &args)
    }

    pub fn remove_submodule_registration(
        &self,
        root: &Path,
        name: &str,
        path: &Path,
    ) -> Result<()> {
        crate::working::relative(&NativePath::new(path))?;
        // Keep the child's directory and Git metadata. Never use rm -r, deinit or --force.
        run_offline_write(
            root,
            &[
                "rm".into(),
                "--cached".into(),
                "--".into(),
                path.as_os_str().into(),
            ],
        )?;
        // --cached does not edit .gitmodules. Remove only the reviewed section.
        run_offline_write(
            root,
            &[
                "config".into(),
                "--file".into(),
                ".gitmodules".into(),
                "--remove-section".into(),
                format!("submodule.{name}").into(),
            ],
        )?;
        run_offline_write(root, &["add".into(), "--".into(), ".gitmodules".into()])
    }
}
