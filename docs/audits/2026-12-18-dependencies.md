# GitNova 1.28.0 dependency and desktop hardening review

Base commit `e6547dd`. The checks used the desktop npm lockfile, all public
crates.io dependencies in the workspace lockfile, and disposable repositories.
Only public package names and versions were queried. No customer repository
contents or credentials were submitted.

| Check | Initial result | After updating |
| --- | --- | --- |
| npm audit, including development packages | Vite 8.3.6, one critical development server advisory | Vite 8.3.7, zero advisories reported |
| OSV batch lookup, 557 crates.io package versions | Three serde_json advisories plus six maintenance notices | serde_json 1.0.157, six maintenance notices |

The [Vite advisory](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)
covers a network-exposed development server. GitNova's development command
binds to loopback and the macOS release embeds the compiled UI. The workspace
now requires a serde_json release covering [RawValue validation](https://rustsec.org/advisories/RUSTSEC-2026-0649.html),
[stack usage during parsing](https://rustsec.org/advisories/RUSTSEC-2026-0650.html)
and [map-key error handling](https://rustsec.org/advisories/RUSTSEC-2026-0659.html).

The following unmaintained crates account for nine locked package versions.
RustSec lists no patched versions. Migration requires separate compatibility review.

- [chrono](https://rustsec.org/advisories/RUSTSEC-2026-0543.html) 0.4.45
- [proc-macro-error](https://rustsec.org/advisories/RUSTSEC-2024-0370.html) 1.0.4
- [unsafe-libyaml](https://rustsec.org/advisories/RUSTSEC-2024-0449.html) 0.2.11
- [zbus_names](https://rustsec.org/advisories/RUSTSEC-2026-0371.html) 3.0.0 and 4.3.5
- [zvariant](https://rustsec.org/advisories/RUSTSEC-2026-0370.html) and
  [zvariant_derive](https://rustsec.org/advisories/RUSTSEC-2026-0372.html) 4.2.0 and 5.15.1

Desktop content policy now disallows native HTML form submission and base URL
overrides. The new submodule download review checks the resolved URL, manifest,
parent branch and index, and destination before invoking Git. It keeps nested
downloads off and reuses the isolated clone template and hooks directory.

The OSV lookup excludes local code and the locally patched GLib source. The
checks do not cover system Git, WebView, SSH, installed credential helpers or
live servers. No penetration testing or cross-platform certification was performed.
