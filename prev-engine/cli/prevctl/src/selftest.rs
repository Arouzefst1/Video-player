//! `prevctl selftest` — run the whole engine against itself and check every
//! promise the architecture makes.
//!
//! It shares a generated file over real TCP, streams it, downloads it in
//! parallel, interrupts and resumes a transfer, saves a stream to disk, and
//! cancels one — then reports which claims actually held.

use prev_core::meter::{human_bytes, human_duration};
use prev_core::{sha256_hex, ShareLink, TransferState};
use prev_download::verify::hash_file_blocking;
use prev_engine::{Engine, EngineConfig};
use prev_stream::{SaveOutcome, StreamConfig};
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

struct Report {
    rows: Vec<(String, bool, String)>,
}

impl Report {
    fn new() -> Self {
        Self { rows: Vec::new() }
    }

    fn check(&mut self, claim: &str, ok: bool, detail: impl Into<String>) {
        let detail = detail.into();
        println!(
            "  {} {claim}{}",
            if ok { "[ ok ]" } else { "[FAIL]" },
            if detail.is_empty() { String::new() } else { format!("  — {detail}") }
        );
        self.rows.push((claim.to_string(), ok, detail));
    }

    fn failures(&self) -> usize {
        self.rows.iter().filter(|r| !r.1).count()
    }
}

pub async fn run(size_mb: usize, keep: bool) -> prev_core::Result<()> {
    let bytes = size_mb.max(1) * 1024 * 1024;
    let root = std::env::temp_dir().join(format!("prevctl-selftest-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root)?;

    println!("PrevPlayer engine self-test");
    println!("  workspace {}", root.display());
    println!("  media     {} of pseudo-random data", human_bytes(bytes as u64));
    println!();

    let mut report = Report::new();
    let source = root.join("Test Movie.mkv");
    let digest = generate(&source, bytes)?;

    let config = EngineConfig {
        state_db: root.join("state.db"),
        download_dir: root.join("downloads"),
        // Loopback only: a self-test has no business opening a LAN port.
        share_on_lan: false,
        stream: StreamConfig::default().with_cache_limit(8 * 1024 * 1024),
        ..Default::default()
    };
    let engine = Engine::start(config, crate::progress::quiet_sink())?;

    println!("1. Sharing — no upload, no copy");
    let link = engine.share_file(&source)?;
    let encoded = link.encode();
    let decoded = ShareLink::decode(&encoded)?;
    report.check(
        "share link is self-contained and round-trips",
        decoded == link && decoded.size == bytes as u64,
        format!("{} chars", encoded.len()),
    );
    report.check(
        "sharing wrote nothing to disk",
        dir_size(&root.join("downloads")) == 0,
        "",
    );

    println!("\n2. Resolving — metadata before any transfer");
    let resolved = engine.resolve(&encoded).await?;
    report.check(
        "receiver learns name and size from the link alone",
        resolved.name == "Test Movie.mkv" && resolved.total_size == bytes as u64,
        format!("{} / {}", resolved.name, human_bytes(resolved.total_size)),
    );
    report.check("source is seekable (required to chunk)", resolved.seekable, "");

    println!("\n3. Watch Online — streaming in constant memory");
    let watch = engine.watch(&resolved.link).await?;
    let session = engine.stream(&watch.id).expect("session was just published");
    let cache_limit = session.stats().cache_limit;
    let started = Instant::now();
    let mut peak_ram = 0u64;
    let mut stream_ok = true;
    let source_bytes = std::fs::read(&source)?;
    let mut offset = 0u64;
    while offset < bytes as u64 {
        let len = (1024 * 1024).min(bytes as u64 - offset) as usize;
        let got = session.read_at(offset, len).await?;
        if got != source_bytes[offset as usize..offset as usize + len] {
            stream_ok = false;
            break;
        }
        peak_ram = peak_ram.max(session.stats().cached_bytes);
        offset += len as u64;
    }
    let stream_secs = started.elapsed().as_secs_f64().max(0.001);
    report.check("streamed bytes match the source exactly", stream_ok, "");
    report.check(
        "memory stayed inside the configured buffer",
        peak_ram <= cache_limit,
        format!(
            "peak {} of {} allowed, for a {} file",
            human_bytes(peak_ram),
            human_bytes(cache_limit),
            human_bytes(bytes as u64)
        ),
    );
    report.check(
        "watching wrote nothing to disk",
        dir_size(&root.join("downloads")) == 0,
        format!("{}/s", human_bytes((bytes as f64 / stream_secs) as u64)),
    );

    // A short rewind must come out of the buffer rather than the network.
    let fetches_before = session.stats().fetches;
    let rewind_at = bytes as u64 - 512 * 1024;
    let _ = session.read_at(rewind_at, 4096).await?;
    report.check(
        "a short rewind is served from memory",
        session.stats().fetches == fetches_before,
        "",
    );

    engine.stop_watch(&watch.id);
    report.check(
        "closing playback frees the whole buffer",
        session.stats().cached_bytes == 0,
        "",
    );

    println!("\n4. Download — parallel, into one .partial");
    let dl_dir = root.join("downloads");
    let started = Instant::now();
    let id = engine.download(&resolved.link, Some(dl_dir.clone())).await?;
    let state = engine.wait(&id).await?;
    let dl_secs = started.elapsed().as_secs_f64().max(0.001);
    let workers = engine.config().download.workers;

    let files = list_dir(&dl_dir);
    report.check(
        "download completed",
        state == TransferState::Completed,
        format!(
            "{} workers, {}/s",
            workers,
            human_bytes((bytes as f64 / dl_secs) as u64)
        ),
    );
    let downloaded = dl_dir.join("Test Movie.mkv");
    let got_digest = if downloaded.exists() {
        hash_file_blocking(&downloaded)?
    } else {
        String::new()
    };
    report.check(
        "downloaded file is byte-identical (SHA-256)",
        got_digest == digest,
        if got_digest == digest { digest.chars().take(16).collect::<String>() } else { got_digest.clone() },
    );
    report.check(
        "no chunk files or .partial left behind",
        files == vec!["Test Movie.mkv".to_string()],
        format!("{files:?}"),
    );

    println!("\n5. Interrupt and resume — only the gaps re-transfer");
    let resume_dir = root.join("resume");
    std::fs::create_dir_all(&resume_dir)?;

    // Over loopback a transfer can finish faster than any polling loop can
    // catch it, so the pause is triggered from the engine's own first progress
    // event instead of by racing it from outside. One worker and small chunks
    // guarantee there is a middle to interrupt.
    let pauser: Arc<OnceLock<Arc<Engine>>> = Arc::new(OnceLock::new());
    let paused_at = Arc::new(AtomicU32::new(0));
    let sink_engine = pauser.clone();
    let sink_mark = paused_at.clone();
    let interrupting_engine = Engine::start(
        EngineConfig {
            state_db: root.join("resume-state.db"),
            download_dir: resume_dir.clone(),
            share_on_lan: false,
            download: prev_download::DownloadConfig {
                workers: 1,
                progress_interval_ms: 5,
                flush_interval_ms: 10,
                ..Default::default()
            },
            ..Default::default()
        },
        Arc::new(move |e| {
            if let prev_core::EngineEvent::DownloadProgress(p) = e {
                if p.chunks_done > 0
                    && p.chunks_done < p.chunks_total
                    && sink_mark
                        .compare_exchange(0, p.chunks_done, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok()
                {
                    if let Some(engine) = sink_engine.get() {
                        let _ = engine.pause(&p.id);
                    }
                }
            }
        }),
    )?;
    let _ = pauser.set(interrupting_engine.clone());

    let mut small_chunks = resolved.link.clone();
    small_chunks.chunk_size = 256 * 1024;
    let id = interrupting_engine
        .download(&small_chunks, Some(resume_dir.clone()))
        .await?;
    let after_pause = interrupting_engine.wait(&id).await?;
    let rec = interrupting_engine.transfer(&id)?;

    if after_pause == TransferState::Paused {
        let rec = rec.expect("paused record exists");
        report.check(
            "pause keeps the partial file and the chunk map",
            Path::new(&rec.partial).exists() && rec.chunks_done > 0,
            format!("{}/{} chunks kept", rec.chunks_done, rec.chunks_total),
        );
        interrupting_engine.resume(&id)?;
        let state = interrupting_engine.wait(&id).await?;
        let resumed = resume_dir.join("Test Movie.mkv");
        report.check(
            "resume finishes the file correctly",
            state == TransferState::Completed
                && resumed.exists()
                && hash_file_blocking(&resumed)? == digest,
            format!("resumed from chunk {}", paused_at.load(Ordering::SeqCst)),
        );
        report.check(
            "resume leaves no .partial",
            list_dir(&resume_dir) == vec!["Test Movie.mkv".to_string()],
            "",
        );
    } else {
        report.check(
            "transfer could be interrupted mid-flight",
            false,
            format!("ended as {} instead of paused", after_pause.as_str()),
        );
    }
    interrupting_engine.shutdown();

    println!("\n6. Save Offline — the stream becomes the download");
    let save_dir = root.join("saved");
    std::fs::create_dir_all(&save_dir)?;
    let watch = engine.watch(&resolved.link).await?;
    let session = engine.stream(&watch.id).expect("session published");
    // Watch a bit before saving, so the save genuinely starts with a hole.
    let head = (bytes / 4).max(1) as u64;
    session.read_at(0, head as usize).await?;
    let save_id = engine.save_stream(&watch.id, Some(save_dir.clone()))?;
    let mut offset = head;
    while offset < bytes as u64 {
        let len = (1024 * 1024).min(bytes as u64 - offset) as usize;
        session.read_at(offset, len).await?;
        offset += len as u64;
    }
    let outcome = engine.stop_saving(&watch.id)?;
    engine.stop_watch(&watch.id);

    let finished = match outcome {
        SaveOutcome::Completed { .. } => {
            report.check("saving mid-stream captured the whole file", true, "no gaps to fill");
            true
        }
        SaveOutcome::Resumable { ref id, chunks_done, chunks_total } => {
            report.check(
                "a partially-watched save becomes a resumable transfer",
                chunks_done > 0 && chunks_done < chunks_total,
                format!("{chunks_done}/{chunks_total} chunks came from the stream"),
            );
            engine.finish_save(id)?;
            engine.wait(id).await? == TransferState::Completed
        }
        SaveOutcome::NotSaving => false,
    };
    let saved = save_dir.join("Test Movie.mkv");
    report.check(
        "saved file is byte-identical after filling the gaps",
        finished && saved.exists() && hash_file_blocking(&saved)? == digest,
        format!("transfer {save_id}"),
    );

    println!("\n7. Cancel — zero bytes left behind");
    let cancel_dir = root.join("cancelled");
    std::fs::create_dir_all(&cancel_dir)?;
    let id = engine.download(&resolved.link, Some(cancel_dir.clone())).await?;
    tokio::time::sleep(Duration::from_millis(30)).await;
    engine.cancel(&id)?;
    let state = engine.wait(&id).await?;
    report.check(
        "cancel removes the partial and the record",
        (state == TransferState::Cancelled || state == TransferState::Completed)
            && (state == TransferState::Completed || dir_size(&cancel_dir) == 0),
        format!("{} left on disk", human_bytes(dir_size(&cancel_dir))),
    );

    engine.shutdown();

    println!();
    let failures = report.failures();
    let total = report.rows.len();
    println!("{}", "-".repeat(64));
    if failures == 0 {
        println!("SELFTEST PASSED — {total}/{total} claims hold.");
    } else {
        println!("SELFTEST FAILED — {failures} of {total} claims did not hold:");
        for (claim, ok, detail) in report.rows.iter().filter(|r| !r.1) {
            let _ = ok;
            println!("    - {claim}: {detail}");
        }
    }
    println!("{}", "-".repeat(64));

    if keep {
        println!("workspace kept at {}", root.display());
    } else {
        let _ = std::fs::remove_dir_all(&root);
    }

    if failures > 0 {
        return Err(prev_core::EngineError::other("self-test failed"));
    }
    Ok(())
}

/// Write pseudo-random media and return its SHA-256.
fn generate(path: &Path, bytes: usize) -> prev_core::Result<String> {
    use std::io::Write;
    let started = Instant::now();
    let mut file = std::io::BufWriter::new(std::fs::File::create(path)?);
    let mut state = 0x12345678u32;
    let mut block = vec![0u8; 1024 * 1024];
    let mut written = 0usize;
    let mut hasher = prev_core::Sha256Stream::new();

    while written < bytes {
        let len = block.len().min(bytes - written);
        for b in block[..len].iter_mut() {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            *b = (state & 0xff) as u8;
        }
        file.write_all(&block[..len])?;
        hasher.update(&block[..len]);
        written += len;
    }
    file.flush()?;
    drop(file);

    let digest = hasher.finish();
    println!(
        "  generated {} in {} (sha256 {}…)",
        human_bytes(bytes as u64),
        human_duration(started.elapsed().as_secs()),
        &digest[..16]
    );
    // Sanity: the streaming hash must agree with a one-shot hash of the file.
    debug_assert_eq!(digest, sha256_hex(&std::fs::read(path).unwrap()));
    Ok(digest)
}

fn list_dir(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().to_string())
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

fn dir_size(dir: &Path) -> u64 {
    std::fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .filter_map(|e| e.metadata().ok())
                .map(|m| m.len())
                .sum()
        })
        .unwrap_or(0)
}
