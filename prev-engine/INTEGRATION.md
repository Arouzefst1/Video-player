# Wiring the engine into `full-engine/`

The engine is a plain Rust library, so integration is a dependency, one managed
state object, and a thin command layer. Nothing in `prev-engine` needs to change.

**Nothing here has been applied to the app yet** — `full-engine/` still uses its
own `share.rs` and `lan.rs`. This is the plan for when you want to make the
switch.

---

## What it replaces

| Today in `full-engine/src-tauri/src/` | Becomes |
|---|---|
| `share.rs::download_file` — single-stream, append-only, resumes by file length | `Engine::download` — N workers, chunk map, verified |
| `share.rs::download_control` | `Engine::pause` / `cancel` |
| `lan.rs` — whole file, no revocation ids, sequential id from nanotime | `Engine::share_file` / `share_folder`, hash-derived ids, lazy digests |
| *(nothing)* | `Engine::watch` — Watch Online with a bounded buffer |
| *(nothing)* | `Engine::save_stream` — Save Offline mid-playback |

`share.rs::github_api` and `upload_github_asset` are unrelated to transfers and
should stay as they are. A GitHub asset URL already works as a download source:
`ShareLink::decode("https://…/releases/download/…")` resolves to the HTTP
transport.

---

## 1. Dependency

`full-engine/src-tauri/Cargo.toml`:

```toml
prev-engine = { path = "../../prev-engine/crates/prev-engine" }
prev-core   = { path = "../../prev-engine/crates/prev-core" }
```

Tauri already runs a multi-threaded tokio runtime, which is what
`Engine::start` requires.

---

## 2. Managed state

```rust
// src-tauri/src/engine.rs
use prev_engine::{Engine, EngineConfig};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};

pub struct EngineState(pub Arc<Engine>);

pub fn init(app: &AppHandle) -> tauri::Result<()> {
    let dir = app.path().app_data_dir()?;
    let handle = app.clone();

    let engine = Engine::start(
        EngineConfig {
            state_db: dir.join("transfers.db"),
            download_dir: prev_engine::default_download_dir(),
            ..Default::default()
        },
        // Every progress tick, state change and buffer stat becomes one event.
        Arc::new(move |event| {
            let _ = handle.emit("prev-engine", event);
        }),
    )?;

    app.manage(EngineState(engine));
    Ok(())
}
```

Call it from `setup(|app| { engine::init(app.handle())?; Ok(()) })` in
[lib.rs](../full-engine/src-tauri/src/lib.rs).

---

## 3. Commands

Each one is a two-line passthrough — that is the point of the façade.

```rust
#[tauri::command]
async fn share_file(state: State<'_, EngineState>, path: String) -> Result<String, String> {
    state.0.share_file(&path).map(|l| l.encode()).map_err(|e| e.to_string())
}

#[tauri::command]
async fn resolve_share(state: State<'_, EngineState>, link: String)
    -> Result<prev_engine::ResolvedShare, String> {
    state.0.resolve(&link).await.map_err(|e| e.to_string())
}

/// Returns a plain http://127.0.0.1 URL — hand it straight to loadfile().
#[tauri::command]
async fn watch_share(state: State<'_, EngineState>, link: String)
    -> Result<prev_engine::WatchHandle, String> {
    let r = state.0.resolve(&link).await.map_err(|e| e.to_string())?;
    state.0.watch(&r.link).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn download_share(state: State<'_, EngineState>, link: String)
    -> Result<Vec<String>, String> {
    let r = state.0.resolve(&link).await.map_err(|e| e.to_string())?;
    state.0.download_all(&r, None).await.map_err(|e| e.to_string())
}

// pause / resume / cancel / transfers / stop_watch / save_stream / stop_saving
// are all one-liners in the same shape.
```

---

## 4. Frontend

The engine emits one event channel. In `full-engine/App.tsx`:

```ts
listen<EngineEvent>('prev-engine', ({ payload }) => {
  switch (payload.kind) {
    case 'downloadProgress': updateRow(payload); break;
    case 'downloadState':    finishRow(payload); break;
    case 'streamStats':      updateBufferBar(payload); break;
    case 'chunkRepaired':    /* a chunk failed its checksum, being re-fetched */ break;
  }
});
```

Payloads are camelCase and already match the shapes
`components/DownloadsPanel.tsx` renders. Two fields are new and worth surfacing:

- `downloadState.verification` — `"verified" | "sizeOnly" | "skipped"`. Only show
  a checkmark for `verified`; `sizeOnly` means the source published no checksum.
- `streamStats.bufferedAhead` / `cachedBytes` / `cacheLimit` — enough for a
  buffer indicator on the player.

### Watch Online with mpv

```ts
const { url } = await invoke('watch_share', { link });
await mpv.loadfile(url);          // an ordinary seekable HTTP URL
```

mpv does its own read-ahead on top of the engine's buffer; the engine's job is
to make seeking cheap and memory bounded. Call `stop_watch(id)` when playback
ends so the buffer is freed.

---

## 5. Settings worth exposing

The architecture note asked for a user-facing streaming cache size. It maps to
one config value:

```rust
EngineConfig {
    stream: StreamConfig::default().with_cache_limit(mb * 1024 * 1024),
    ..
}
```

`with_cache_limit` clamps the prefetch window to fit inside the cache, so a user
picking 50 MB cannot create a configuration that evicts the chunks it just
fetched. Sensible menu: 50 MB / 100 MB / 250 MB / 500 MB / 1 GB (default 256 MB).

Also worth exposing: `download.workers` (default `cpus × 2`, capped at 16) and
`download.memory_budget` (default 128 MB).

---

## 6. Migration notes

- **Existing downloads.** The old `share.rs` resumes by file length; the new
  engine resumes by chunk map. There is no migration path between them, so let
  in-flight old downloads finish on the old code path, or accept that they
  restart once.
- **Deep links.** The app already registers `prevplayer://`. `ShareLink::decode`
  accepts `prev://…` and bare `http(s)://…`; if you want the OS to hand
  `prevplayer://` links to the app, strip that prefix before decoding, or add
  the scheme to `ShareLink::decode`.
- **Ports.** The share server binds `0.0.0.0:0` (LAN, on first share only) and
  the playback server binds `127.0.0.1:0`. Both are ephemeral; nothing needs
  firewall configuration beyond the LAN share prompt Windows already shows.
- **Bundle size.** Adds `rusqlite` (bundled SQLite, ~1 MB) on top of dependencies
  the app already has.

---

## 7. Verify before you commit to it

```bash
cd prev-engine
cargo test --workspace
cargo run -p prevctl -- selftest --size 1024
```

The 1 GB run is the one worth watching: it holds peak buffer at 8 MB while
streaming, and reports byte-identical SHA-256 after download, resume and save.
