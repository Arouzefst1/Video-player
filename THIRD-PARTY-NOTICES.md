# Third-party notices

PREV Player's own source code is MIT licensed — see [LICENSE](LICENSE). You may use,
modify, sell, and redistribute it with no restriction beyond keeping the copyright
notice.

The **installer**, however, ships a few files that were written by other people and
carry their own terms. Those files are not covered by the MIT license above, and this
page is what keeps redistribution of the installer legitimate.

---

## mpv — the playback engine

| | |
|---|---|
| **File** | `src-tauri/resources/mpv/mpv.exe` |
| **Version** | `v0.41.0-244-gaf9c81fa1` (FFmpeg `N-123099-g862338fe3`, libplacebo `v7.360.0`) |
| **License** | **GPL v2 or later** — standard Windows builds enable GPL components |
| **Source** | <https://github.com/mpv-player/mpv> · <https://mpv.io> |
| **FFmpeg source** | <https://ffmpeg.org/download.html> |

### Why this does not affect PREV Player's MIT license

PREV Player **launches mpv as a separate process** and talks to it over an IPC pipe.
It does not link against `libmpv`, does not statically include any mpv or FFmpeg code,
and does not derive from it. Under the GPL this is aggregation of independent programs,
not a combined work — so mpv's copyleft stays with `mpv.exe` and does not extend to this
codebase. PREV Player runs against any mpv on `PATH` and is fully functional without the
bundled copy.

### What you must do if you redistribute the installer

Distributing a GPL binary carries two obligations. Both are easy:

1. **Keep this notice** with whatever you ship, so recipients know mpv is in there and
   under what terms.
2. **Make mpv's source available** to anyone you give the binary to. Linking to the
   upstream tag you built from (above) satisfies this for unmodified upstream builds.
   If you patch mpv, you must publish your patched source under the GPL.

You do **not** have to open-source your own changes to PREV Player because of this.

### Avoiding the obligation entirely

Ship the installer **without** `src-tauri/resources/mpv/` and let the app use whatever
mpv the user already has on `PATH`. Then nothing you distribute is GPL, and MIT is the
only license involved. (mpv can also be built LGPL-only with `--enable-lgpl`, at the
cost of some codecs and filters.)

---

## d3dcompiler_43.dll

| | |
|---|---|
| **File** | `src-tauri/resources/mpv/d3dcompiler_43.dll` |
| **Owner** | Microsoft Corporation |
| **Terms** | Redistributable under the DirectX SDK EULA |

Required by mpv's Direct3D output path on systems that lack it. Redistribution
alongside an application is permitted; the file may not be modified.

---

## Microsoft Edge WebView2

The UI renders in WebView2, which is part of Windows or installed by the bundled
evergreen bootstrapper. It is governed by the
[Microsoft Edge WebView2 Runtime terms](https://developer.microsoft.com/microsoft-edge/webview2/)
and is not redistributed as source by this project.

---

## Bundled libraries

All of the following are permissive — MIT or Apache-2.0 — and impose no obligation
beyond retaining their copyright notices, which happens automatically in the built
artifacts and in `node_modules/` / `~/.cargo/` for source builds.

**Rust / desktop shell**

| Component | License |
|---|---|
| Tauri v2 and official plugins (`dialog`, `fs`, `opener`, `process`, `updater`, `deep-link`) | MIT / Apache-2.0 |
| `tokio`, `reqwest`, `serde`, `serde_json`, `anyhow`, `thiserror`, `bytes`, `futures-util`, `async-trait` | MIT / Apache-2.0 |
| `sha2`, `base64`, `tiny_http` | MIT / Apache-2.0 |
| `rusqlite` (bundled SQLite) | MIT — SQLite itself is public domain |

**Front end**

| Component | License |
|---|---|
| React 19 · React DOM | MIT |
| TypeScript · Vite | Apache-2.0 · MIT |
| Tailwind CSS · PostCSS · Autoprefixer | MIT |
| `@dnd-kit/core`, `/sortable`, `/utilities` | MIT |
| `lucide-react` | ISC |

A complete, machine-generated dependency inventory is available at any time with
`npm ls --all` and `cargo tree`.

---

## Summary

| What you're redistributing | License you must honour |
|---|---|
| PREV Player source code | MIT — keep the copyright notice |
| PREV Player build **without** bundled mpv | MIT — keep the copyright notice |
| PREV Player installer **with** bundled mpv | MIT for the app + GPL v2+ for `mpv.exe` (keep this notice, offer mpv's source) |
