//! On-demand local agent inventory only. This does not test access to any remote.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    status: &'static str,
    count: usize,
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(super) fn check() -> Status {
    Status {
        status: "unsupported",
        count: 0,
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(super) fn check() -> Status {
    use std::{
        io::Read,
        process::{Command, Stdio},
        thread,
        time::{Duration, Instant},
    };

    let Some(socket) = std::env::var_os("SSH_AUTH_SOCK").filter(|s| !s.is_empty()) else {
        return UNAVAILABLE;
    };
    let Ok(mut child) = Command::new("/usr/bin/ssh-add")
        .arg("-l")
        .env_clear()
        .env("SSH_AUTH_SOCK", socket)
        .env("SSH_ASKPASS_REQUIRE", "never")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
    else {
        return UNAVAILABLE;
    };

    // Drain concurrently so a full pipe cannot block exit. Closing the reader
    // at the cap also bounds memory for agents with very large key comments.
    let started = Instant::now();
    let reader = child.stdout.take().and_then(|stdout| {
        thread::Builder::new()
            .spawn(move || {
                let mut bytes = Vec::new();
                stdout.take(LIMIT as u64 + 1).read_to_end(&mut bytes)?;
                Ok::<_, std::io::Error>(bytes)
            })
            .ok()
    });
    let mut code = None;
    while reader.is_some() && started.elapsed() < Duration::from_secs(3) {
        match child.try_wait() {
            Ok(Some(exit)) => {
                code = exit.code();
                break;
            }
            Ok(None) => thread::sleep(Duration::from_millis(10)),
            Err(_) => break,
        }
    }
    if code.is_none() {
        let _ = child.kill();
        let _ = child.wait();
    }
    match reader.and_then(|handle| handle.join().ok()) {
        Some(Ok(bytes)) => classify(code, &bytes),
        _ => UNAVAILABLE,
    }
}

#[cfg(any(test, target_os = "macos", target_os = "linux"))]
const LIMIT: usize = 64 * 1024;

#[cfg(any(test, target_os = "macos", target_os = "linux"))]
const UNAVAILABLE: Status = Status {
    status: "unavailable",
    count: 0,
};

#[cfg(any(test, target_os = "macos", target_os = "linux"))]
fn classify(code: Option<i32>, bytes: &[u8]) -> Status {
    if bytes.len() > LIMIT {
        return UNAVAILABLE;
    }
    // Exit 1 can also mean an agent error. Only recognize the explicit empty response.
    if code == Some(1) && bytes.trim_ascii() == b"The agent has no identities." {
        return Status {
            status: "empty",
            count: 0,
        };
    }
    if code != Some(0) || bytes.is_empty() {
        return UNAVAILABLE;
    }
    let mut count = 0;
    for line in bytes.trim_ascii_end().split(|&b| b == b'\n') {
        let mut fields = line.splitn(2, |&b| b == b' ');
        let (Some(bits), Some(rest)) = (fields.next(), fields.next()) else {
            return UNAVAILABLE;
        };
        if bits.is_empty()
            || !bits.iter().all(u8::is_ascii_digit)
            || !(rest.starts_with(b"SHA256:") || rest.starts_with(b"MD5:"))
        {
            return UNAVAILABLE;
        }
        count += 1;
    }
    Status {
        status: "ready",
        count,
    }
}

#[cfg(test)]
mod tests {
    use super::{classify, LIMIT};
    use serde_json::{json, to_value};

    #[test]
    fn reports_counts_without_fingerprints_or_comments() {
        let output = b"256 SHA256:example first (ED25519)\n2048 SHA256:more second (RSA)\n";
        assert_eq!(
            to_value(classify(Some(0), output)).unwrap(),
            json!({"status": "ready", "count": 2})
        );
        assert_eq!(
            to_value(classify(Some(1), b"The agent has no identities.\n")).unwrap(),
            json!({"status": "empty", "count": 0})
        );
    }

    #[test]
    fn does_not_confuse_errors_timeouts_or_truncation_with_empty() {
        let oversized = vec![b'x'; LIMIT + 1];
        for (code, bytes) in [
            (Some(1), b"".as_slice()),
            (Some(2), b"unreachable"),
            (None, b"256 SHA256:partial"),
            (Some(0), b"unexpected"),
            (Some(0), oversized.as_slice()),
        ] {
            assert_eq!(
                to_value(classify(code, bytes)).unwrap(),
                json!({"status": "unavailable", "count": 0})
            );
        }
    }
}
