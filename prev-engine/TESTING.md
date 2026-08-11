# Testing with a real player, and with a device that has no player

Two things people assume are hard here, and neither is:

1. **You don't need PrevPlayer on the receiving device.** A share is a plain HTTP
   URL with byte-range support. Any browser, VLC, mpv, phone or smart TV can open
   it. PrevPlayer on the receiver only adds the nice parts — resumable parallel
   download, the rolling buffer, checksum verification.
2. **You don't need a second machine to test.** Everything below works on one
   laptop against `127.0.0.1`, then works unchanged across the LAN.

---

## A. On this machine, with the real mpv

The app already bundles mpv at
`full-engine/src-tauri/resources/mpv/mpv.exe`. Point it at either URL the engine
produces.

**Terminal 1 — share a real video:**

```bash
cd prev-engine
cargo run --release -p prevctl -- share "D:/Movies/Your Movie.mkv"
```

It prints a `prev://…` link and a `direct url`. Leave it running.

**Terminal 2 — Watch Online through the rolling buffer:**

```bash
cargo run --release -p prevctl -- watch "prev://…" --cache 64 \
  --play "../full-engine/src-tauri/resources/mpv/mpv.exe"
```

`--play` launches mpv against the stream URL and leaves the engine serving until
mpv exits or you press Ctrl-C. While it plays, the live line shows what the
buffer is doing:

```
at   118.0 MB | buffer   41.0 MB ahead,   22.0 MB behind | RAM   63.0 MB /   64.0 MB | 16 chunks | 365 fetches
```

Seek around in mpv and watch `ahead`/`behind` re-centre while `RAM` stays under
the cap. That is the whole architecture, visible.

Without `--play`, it just prints the URL and waits — paste that URL into any
player, including the app itself.

**Download instead of watching:**

```bash
cargo run --release -p prevctl -- get "prev://…" -o ./downloads -j 8
```

---

## B. From another device that does *not* have PrevPlayer

Run the share **without** `--local` so it binds the LAN:

```bash
cargo run --release -p prevctl -- share "D:/Movies/Your Movie.mkv"
#   direct url: http://192.168.0.107:54902/s/83b66c96a0a52906
```

Then on the phone / other laptop / TV, on the same Wi-Fi:

| Receiver | What to do |
|---|---|
| **Any browser** | Paste the `direct url`. MP4/WebM play inline; MKV downloads (browsers can't demux MKV — not our limitation). |
| **VLC** (desktop, iOS, Android) | Media → Open Network Stream → paste the URL. Seeking works. |
| **mpv** | `mpv "http://192.168.0.107:54902/s/…"` |
| **A TV / Chromecast** | Anything that accepts an HTTP media URL. |
| **curl / wget** | `curl -O -J "http://…"` — plain file download. |

Only the sender needs the engine. Nothing is uploaded, and the link dies when the
sender's process exits.

**If the other device can't reach it**, in order of likelihood:

1. Windows Firewall is blocking the port — allow the app when prompted, or run
   the share once and click "Allow access".
2. The devices are on different networks (guest Wi-Fi vs main, or one on
   Ethernet + VLAN). `prevctl share` prints the address it detected; ping it.
3. "Client isolation" / "AP isolation" is on in the router — common on guest
   networks, and it blocks device-to-device traffic entirely.

Sanity check from the other device's browser: `http://192.168.0.107:54902/health`
should print `ok`.

---

## C. Proving it rigorously, not just "it looked fine"

Eyeballing playback misses corruption. Compare decoded frames instead — this
decodes 3 seconds starting at 60s from both the local file and the stream, and
compares per-frame checksums:

```bash
ffmpeg -ss 60 -i "Your Movie.mkv"      -t 3 -f framemd5 -c copy local.md5
ffmpeg -ss 60 -i "http://…/s/<id>"     -t 3 -f framemd5 -c copy remote.md5
diff local.md5 remote.md5 && echo "bit-exact"
```

Both the direct share URL and the Watch Online URL pass this on a 223 MB
1080p H.264/AAC MKV — 340 frames, identical checksums, including the seek.

`ffprobe "http://…"` is a quick smoke test on its own: if it reports the correct
`duration`, seeking works, because reading an MKV's duration requires jumping to
the cues at the end of the file.

---

## D. Once it's wired into the app

After following [INTEGRATION.md](INTEGRATION.md), the same two URLs come from
Tauri commands instead of the CLI:

```ts
const { url } = await invoke('watch_share', { link });
await mpv.loadfile(url);        // exactly what prevctl --play does
```

So anything verified with `prevctl --play mpv.exe` behaves identically in the
app — same engine, same URL, same player binary.

---

## A bug this kind of testing catches

The first real-mpv run failed outright: `Seek failed (to 233836379, size -40)`,
then `Exiting... (Errors when loading file)`.

Cause: tiny_http switches to `Transfer-Encoding: chunked` for any response body
over 32 KB, and a chunked response carries no `Content-Length`. ffmpeg derives
the file size from that header, so `avio_size()` returned `ENOSYS`, every seek
was refused, and an MKV cannot play at all without seeking to its cues.

Fix: `.with_chunked_threshold(usize::MAX)` on media responses, in both the share
server and the playback endpoint. Both now have regression tests asserting
`Content-Length` is present and `chunked` is absent.

**No unit test would have caught this** — the engine's own HTTP transport reads
chunked responses perfectly well. It took a real decoder to expose it.
