# prev-engine

The chunk-based sharing, streaming and download engine for PrevPlayer — built and
tested as a standalone Rust workspace, ready to be dropped into the player.

Nothing here knows about Tauri, React or mpv. It is a library plus a CLI, so the
architecture can be proven on its own before any of it is wired into the app.

```
prev-engine/
├── crates/
│   ├── prev-core/        chunk plan · chunk map · memory pool · share links · events
│   ├── prev-transport/   the Transport trait · HTTP(range) · local file · retry
│   ├── prev-share/       sender: ephemeral LAN server, link generation, lazy digests
│   ├── prev-download/    parallel workers · one .partial · SQLite resume · verification
│   ├── prev-stream/      Watch Online: rolling RAM buffer · local playback URL · save tap
│   └── prev-engine/      the façade the app talks to
└── cli/prevctl/          share · info · get · watch · ls · selftest
```

## Try it

```bash
cargo test --workspace          # 105 tests
cargo run -p prevctl -- selftest --size 48
```

`selftest` generates media, shares it over real TCP, streams it, downloads it in
parallel, interrupts and resumes a transfer, saves a stream to disk and cancels
one — then reports whether each architectural claim actually held.

```
3. Watch Online — streaming in constant memory
  [ ok ] streamed bytes match the source exactly
  [ ok ] memory stayed inside the configured buffer  — peak 8.0 MB of 8.0 MB allowed, for a 48.0 MB file
  [ ok ] watching wrote nothing to disk  — 111.4 MB/s
  [ ok ] a short rewind is served from memory
  [ ok ] closing playback frees the whole buffer

4. Download — parallel, into one .partial
  [ ok ] download completed  — 16 workers, 77.9 MB/s
  [ ok ] downloaded file is byte-identical (SHA-256)
  [ ok ] no chunk files or .partial left behind
```

### With a real player

```bash
# terminal 1 — share
cargo run --release -p prevctl -- share "D:/Movies/Movie.mkv"

# terminal 2 — watch it in the app's own bundled mpv
cargo run --release -p prevctl -- watch "prev://…" --cache 64 \
  --play "../full-engine/src-tauri/resources/mpv/mpv.exe"
```

Verified against a 223 MB 1080p H.264/AAC MKV: mpv seeks to any point, decoded
frames are checksum-identical to the local file, and RAM stays at 63 MB of a
64 MB budget. **The receiving device does not need PrevPlayer** — a share is a
plain range-capable HTTP URL, so VLC, a browser or a phone works.
See [TESTING.md](TESTING.md).

### Two machines, by hand

On the sender:

```bash
cargo run -p prevctl -- share "D:/Movies/Movie.mkv"
# Sharing: Movie.mkv  (4.2 GB)
#   prev://eyJ2IjoxLCJrIjoiZmlsZSIsInQiOiJsYW4i…
```

On the receiver (same Wi-Fi):

```bash
cargo run -p prevctl -- info  "prev://…"          # metadata, no transfer
cargo run -p prevctl -- watch "prev://…"          # prints a URL to open in mpv
cargo run -p prevctl -- get   "prev://…" -o ./dl  # parallel download, resumable
```

## What each layer is responsible for

| Crate | Owns | Deliberately does not |
|---|---|---|
| `prev-core` | Chunk arithmetic, progress bitmap, buffer pool, link format, events | Any I/O |
| `prev-transport` | Fetching byte ranges from *somewhere* | Knowing what the bytes are for |
| `prev-share` | Serving a local file over HTTP, ephemerally | Storing or uploading anything |
| `prev-download` | Scheduling, writing, resuming, verifying | Knowing the transport |
| `prev-stream` | Keeping a window in RAM, serving the player | Writing to disk (unless asked) |
| `prev-engine` | Wiring the above into one API | UI, persistence policy, framework |

See [ARCHITECTURE.md](ARCHITECTURE.md) for the design and
[INTEGRATION.md](INTEGRATION.md) for wiring it into `full-engine/`.

## Formats and codecs

The engine never decodes anything — it moves byte ranges — so **every container
and codec transfers identically**, and any file type works, media or not.
Playback support is whatever the *player* supports, which for mpv is essentially
everything.

Verified end to end (shared → downloaded → streamed → decoded, compared against
the original):

| Container | Codecs | Transfer | Decode via engine | mpv |
|---|---|---|---|---|
| MP4 / MOV | H.264 + AAC | sha256 match | bit-exact | plays |
| MKV | H.265 + AC-3 | sha256 match | bit-exact | plays |
| AVI | MPEG-4 + MP3 | sha256 match | bit-exact | plays |
| WebM | VP9 + Opus | sha256 match | bit-exact | plays |
| TS | MPEG-2 + MP2 | sha256 match | bit-exact | plays |
| WMV | WMV2 + WMA | sha256 match | bit-exact | plays |
| FLAC | FLAC | sha256 match | bit-exact | plays |

Two caveats that are *not* about the engine:

- **Browsers only play what browsers play.** An MKV opened in Chrome downloads
  rather than plays, whatever we send. Use VLC or mpv on the receiving device.
- **Seeking needs an index.** MKV cues and a non-faststart MP4 `moov` live at the
  end of the file, so the player reads the tail first — that works over range
  requests and is already covered by the tests. A format with no index at all
  (raw TS) seeks approximately, exactly as it does from local disk.

## Status

Everything in this workspace is implemented and tested end to end over real TCP.
Two things are worth stating plainly:

- **Range support is required.** A source that ignores HTTP `Range` cannot be
  chunked, so it is rejected with a clear error rather than silently downloaded
  single-threaded. Every transport shipped here supports ranges.
- **Per-chunk verification needs published hashes.** The machinery (detect →
  un-mark → re-fetch that chunk alone) is implemented and tested, but a LAN
  sender cannot afford to hash 40 GB up front, so LAN shares verify the whole
  file at the end against a digest the sender computes lazily on first request.
  When a transport publishes a piece list, per-chunk repair turns on for free.
