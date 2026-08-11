# Architecture

> The media owner always owns the data. PrevPlayer never becomes a storage provider.

Everything below follows from that, plus one implementation decision: **the
engine thinks in chunks, never in files.**

---

## The stack

```
                        host app (Tauri commands, React UI)
────────────────────────────────┼───────────────────────────────────
                            prev-engine                     façade
                                │
        ┌───────────────────────┼───────────────────────┐
        │                       │                       │
   prev-share             prev-stream             prev-download
   (send)                 (watch)                 (keep)
        │                       │                       │
        └───────────────────────┼───────────────────────┘
                            prev-core                    chunk math,
                                │                        map, pool, links
────────────────────────────────┼───────────────────────────────────
                          prev-transport                 the only layer
        ┌───────────────────────┼───────────────────────┐  that moves bytes
      LAN/HTTP              local file              future P2P
```

A layer only ever calls downward. `prev-download` has never heard of HTTP;
`prev-transport` has never heard of downloads. That is what makes a new
transport a single `impl Transport` and nothing else.

---

## 1. The chunk grid

A [`ChunkPlan`](crates/prev-core/src/chunk.rs) lays a fixed grid over a byte
length. Chunk size scales with the media so bookkeeping stays cheap:

| Media | Chunk | Chunks |
|---|---|---|
| ≤ 64 MB | 1 MB | ≤ 64 |
| ≤ 1 GB | 4 MB | ≤ 256 |
| ≤ 8 GB | 8 MB | ≤ 1024 |
| larger | 16 MB | 100 GB → 6400 |

Progress is a packed bitmap, one bit per chunk — a
[`ChunkMap`](crates/prev-core/src/map.rs). **A 100 GB download tracks its state
in 800 bytes**, which is precisely why it can be flushed to SQLite every second
without the write cost mattering.

The plan is persisted alongside progress, because a resumed transfer must use
the same grid it started with.

---

## 2. Transport — the replaceable part

```rust
#[async_trait]
pub trait Transport: Send + Sync + 'static {
    fn scheme(&self) -> &'static str;
    fn describe(&self) -> String;
    async fn stat(&self) -> Result<SourceMeta>;
    async fn read_range(&self, offset: u64, len: u32, out: &mut Vec<u8>) -> Result<()>;
}
```

Two methods. Random access is the whole contract, and parallel download, resume
and seek-during-playback all fall out of it.

`stat` probes with a one-byte range request rather than a `HEAD`: a `206` proves
range support *and* carries the total size, where `Accept-Ranges` is only a
claim. A source that answers `200` to a range request is marked unseekable and
rejected up front — better than silently downloading a 40 GB file from byte zero
to reach the middle.

`read_range` appends into the caller's `Vec`, so a pooled buffer keeps its
allocation across thousands of chunks.

---

## 3. Sharing — ephemeral by construction

`prev-share` runs a small HTTP server that reads the sender's file off disk on
demand. No upload, no copy, no cloud. Stop the share and the link dies
mid-transfer.

```
GET /s/<id>          single file, honours Range
GET /f/<id>          folder manifest (JSON)
GET /f/<id>/<n>      file n of a folder share
GET /h/<id>[/<n>]    whole-file SHA-256, computed lazily on first ask
```

Share ids are 16 hex characters derived from a hash, not a counter — a
sequential id would let anyone on the same Wi-Fi enumerate active shares.

The **link is the metadata service**. It carries transport, URL, name, size,
chunk size and where to ask for a digest, base64url-encoded behind `prev://`.
A receiver learns what it is being offered with zero network calls, which is
what makes the system infrastructure-free.

---

## 4. Downloading — one file, many workers

```
           ┌── worker 1 ──┐
 chunk     ├── worker 2 ──┤   positional        Movie.mkv.partial
 queue ────┼── worker 3 ──┼──── writes ──────►  (preallocated, sparse)
           └── worker N ──┘
```

Workers pull chunk indices from a shared queue, fetch into a pooled buffer,
verify, and write **straight to that chunk's offset** using `pwrite`/`seek_write`
on a shared file handle. There are no `chunk0.bin` files to create, track or
clean up, and the finished media is never copied — just fsynced and renamed.

Worker count is `cpus × 2`, clamped to 4–16. Past roughly 16 streams you add
latency, not throughput.

**Memory is a hard ceiling, not a target.** The
[`MemoryPool`](crates/prev-core/src/pool.rs) hands out a fixed number of reusable
buffers; "no free buffer" back-pressures the network layer instead of growing the
heap. Peak RAM is `capacity × chunk_size` whether the media is 40 MB or 400 GB.

### Resume

The chunk map is the entire durable state. On restart, any row still marked
`running` is demoted to `paused` — nothing claims to be transferring when no
worker exists — and resuming re-queues only the missing chunks.

### Integrity

| Mode | When | On failure |
|---|---|---|
| `Chunks(hashes)` | source publishes a piece list | un-mark that one chunk, re-fetch it, everything else untouched |
| `Whole(sha)` | digest known up front | whole file re-verified at the end |
| `Deferred{url}` | LAN share | sender hashes lazily; receiver collects the digest when it finishes |
| `None` | no digest available | reported honestly as **size-checked only** |

The UI is told which of these actually happened, so "verified" never means
"we hoped".

---

## 5. Watching — the rolling buffer

```
transport ──► rolling RAM buffer ──► local HTTP ──► mpv ──► screen
                     │
                     └─(optional)─► Movie.mkv.partial      "Save Offline"
```

The player is handed an ordinary seekable `http://127.0.0.1:<port>/stream/<id>`
URL. It needs no knowledge of shares, chunks or transports; seeking is just a
`Range` request, and the buffer re-targets itself around the new position.

The [`RingCache`](crates/prev-stream/src/cache.rs) holds only a window:

```
         evicted        kept for rewind      playhead     prefetched
 ... ──────────────┤ ◄──── behind ────► │ ▓▓▓ │ ◄──── ahead ────► ├── not fetched
```

Eviction happens *on insertion*, so there is no background sweeper that can fall
behind and the byte count can never exceed the limit. Stale history is preferred
as the victim over prefetch the player is about to need.

Closing playback frees the buffer immediately. **Disk usage for Watch Online is
zero** unless the user asks otherwise.

### Save Offline — the stream becomes the download

Pressing save attaches a tap: everything already buffered is flushed at once,
and arriving chunks are written to a `.partial` as they land. Because that is the
*same* `.partial` and the *same* chunk map the download engine uses, stopping the
save produces a resumable transfer, and finishing it fetches only the parts
playback never reached.

In the self-test, watching a 48 MB file contributes 44 of 48 chunks; the resume
fetches 4.

---

## 6. Cleanup

| Event | Left on disk |
|---|---|
| Streaming, then closing | nothing |
| Download cancelled | nothing — the `.partial` and the record are removed |
| Download paused | one `.partial` plus an 800-byte row, both needed to resume |
| Download completed | the media file, renamed into place |

There are never chunk files to clean up, because none are ever created.

---

## Deliberate limits

- **Sources must honour HTTP `Range`.** Rejected with a clear error otherwise;
  a fallback sequential path would silently forfeit resume, parallelism and
  seeking, which is worse than saying so.
- **Per-chunk verification requires published hashes.** Implemented and tested,
  but no LAN sender can afford to hash 40 GB before sharing. LAN shares get
  whole-file verification against a lazily computed digest instead.
- **The stream cache is a byte-capped ring, not the pooled allocator.** Cached
  chunks outlive any single operation, so the cache itself enforces the ceiling.
- **`Engine::start` needs a multi-threaded tokio runtime.** The playback endpoint
  blocks its own OS threads on async reads, which a current-thread runtime
  cannot drive.

---

## Where the roadmap plugs in

Because every transfer is expressed as "fetch chunk N from somewhere":

- **Multi-peer / BitTorrent-style** — a `Transport` that picks a peer per chunk.
  The download engine needs no changes; per-chunk hashes turn repair on.
- **Internet P2P** — a `Transport` over a hole-punched connection.
- **Cloud plugins** — a `Transport` plus a link `t` value.
- **Bandwidth throttling / prioritisation** — the chunk queue is the scheduling
  point, and it is already a single shared structure.
- **Duplicate detection, background prefetch, file repair** — all chunk-map
  operations.
