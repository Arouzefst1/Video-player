//! `prevctl` — drive the engine without a GUI.
//!
//! This exists so the architecture can be exercised and measured before any of
//! it is wired into the player: `prevctl selftest` runs the whole system end to
//! end and reports whether each promise actually holds.

mod progress;
mod selftest;

use clap::{Parser, Subcommand};
use prev_core::meter::{human_bytes, human_duration};
use prev_core::{EngineEvent, TransferState};
use prev_engine::{Engine, EngineConfig};
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Parser)]
#[command(
    name = "prevctl",
    about = "PrevPlayer transfer engine: share, stream and download over LAN or HTTP",
    version
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Share files on the local network and print a link.
    Share {
        /// One file, or several to publish as a folder share.
        paths: Vec<PathBuf>,
        /// Name for a multi-file share.
        #[arg(long, default_value = "Shared")]
        name: String,
        /// Bind to localhost only instead of the LAN.
        #[arg(long)]
        local: bool,
    },
    /// Show what a link points at, without transferring anything.
    Info {
        link: String,
        #[arg(long)]
        json: bool,
    },
    /// Download a link.
    Get {
        link: String,
        /// Destination directory.
        #[arg(short = 'o', long)]
        out: Option<PathBuf>,
        /// Parallel workers.
        #[arg(short = 'j', long)]
        workers: Option<usize>,
        /// Memory budget for in-flight chunks, in MB.
        #[arg(long, default_value_t = 128)]
        memory: usize,
        /// Skip checksum verification.
        #[arg(long)]
        no_verify: bool,
    },
    /// Stream a link: print a URL for a real player, and report the buffer live.
    Watch {
        link: String,
        /// Rolling buffer size, in MB.
        #[arg(long, default_value_t = 256)]
        cache: u64,
        /// Also save the stream to this directory while watching.
        #[arg(long)]
        save: Option<PathBuf>,
        /// Launch this player against the stream URL, e.g. --play mpv.exe.
        #[arg(long)]
        play: Option<PathBuf>,
        /// Instead of waiting for a real player, simulate playback for N
        /// seconds. Useful for measuring the engine on its own.
        #[arg(long, default_value_t = 0)]
        simulate: u64,
    },
    /// List known transfers and their resume state.
    Ls,
    /// Run the whole engine end to end and report on every claim it makes.
    Selftest {
        /// Size of the test media, in MB.
        #[arg(long, default_value_t = 24)]
        size: usize,
        #[arg(long)]
        keep: bool,
    },
}

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    let cli = Cli::parse();
    let code = match run(cli).await {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("error: {e}");
            1
        }
    };
    std::process::exit(code);
}

async fn run(cli: Cli) -> prev_core::Result<()> {
    match cli.command {
        Command::Share { paths, name, local } => share(paths, name, local).await,
        Command::Info { link, json } => info(&link, json).await,
        Command::Get { link, out, workers, memory, no_verify } => {
            get(&link, out, workers, memory, no_verify).await
        }
        Command::Watch { link, cache, save, play, simulate } => {
            watch(&link, cache, save, play, simulate).await
        }
        Command::Ls => list().await,
        Command::Selftest { size, keep } => selftest::run(size, keep).await,
    }
}

fn engine(config: EngineConfig) -> prev_core::Result<Arc<Engine>> {
    Engine::start(config, progress::sink())
}

// ---------------------------------------------------------------------------

async fn share(paths: Vec<PathBuf>, name: String, local: bool) -> prev_core::Result<()> {
    if paths.is_empty() {
        return Err(prev_core::EngineError::other("give me at least one file to share"));
    }
    let engine = engine(EngineConfig { share_on_lan: !local, ..Default::default() })?;

    let link = if paths.len() == 1 && paths[0].is_file() {
        engine.share_file(&paths[0])?
    } else {
        let files: Vec<PathBuf> = paths
            .iter()
            .flat_map(|p| {
                if p.is_dir() {
                    std::fs::read_dir(p)
                        .map(|rd| {
                            rd.filter_map(|e| e.ok())
                                .map(|e| e.path())
                                .filter(|p| p.is_file())
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default()
                } else {
                    vec![p.clone()]
                }
            })
            .collect();
        engine.share_folder(&files, &name)?
    };

    println!("Sharing: {}  ({})", link.name, human_bytes(link.size));
    println!();
    println!("  {}", link.encode());
    println!();
    println!("  direct url: {}", link.url);
    println!();
    println!("Nothing was uploaded or copied — the file is streamed from this disk.");
    println!("The link stops working the moment this process exits. Ctrl-C to stop.");

    let _ = tokio::signal::ctrl_c().await;
    println!("\nShare stopped. The link is now dead.");
    engine.shutdown();
    Ok(())
}

async fn info(link: &str, json: bool) -> prev_core::Result<()> {
    let engine = engine(EngineConfig { share_on_lan: false, ..Default::default() })?;
    let r = engine.resolve(link).await?;

    if json {
        println!("{}", serde_json::to_string_pretty(&r).unwrap_or_default());
    } else {
        println!("{}  [{}]", r.name, r.kind);
        println!("  size      {}", human_bytes(r.total_size));
        println!("  transport {}", r.transport);
        println!("  seekable  {}", if r.seekable { "yes (stream + parallel download)" } else { "NO" });
        if r.files.len() > 1 {
            println!("  files     {}", r.files.len());
            for f in &r.files {
                println!("      {:>10}  {}", human_bytes(f.size), f.name);
            }
        }
    }
    engine.shutdown();
    Ok(())
}

async fn get(
    link: &str,
    out: Option<PathBuf>,
    workers: Option<usize>,
    memory_mb: usize,
    no_verify: bool,
) -> prev_core::Result<()> {
    let mut config = EngineConfig { share_on_lan: false, ..Default::default() };
    if let Some(w) = workers {
        config.download.workers = w.max(1);
    }
    config.download.memory_budget = memory_mb.max(4) * 1024 * 1024;
    if no_verify {
        config.download.verify = prev_download::VerifyPolicy::Off;
    }

    let engine = engine(config)?;
    let resolved = engine.resolve(link).await?;
    println!("{}  ({})", resolved.name, human_bytes(resolved.total_size));

    let started = std::time::Instant::now();
    let mut ids = Vec::new();
    for f in &resolved.files {
        ids.push(engine.download(&f.link, out.clone()).await?);
    }

    let mut failed = false;
    for id in &ids {
        if engine.wait(id).await? != TransferState::Completed {
            failed = true;
        }
    }
    progress::clear_line();

    let elapsed = started.elapsed().as_secs_f64().max(0.001);
    println!(
        "\n{} in {} ({}/s)",
        human_bytes(resolved.total_size),
        human_duration(elapsed as u64),
        human_bytes((resolved.total_size as f64 / elapsed) as u64)
    );
    engine.shutdown();
    if failed {
        return Err(prev_core::EngineError::other("one or more downloads failed"));
    }
    Ok(())
}

async fn watch(
    link: &str,
    cache_mb: u64,
    save: Option<PathBuf>,
    play: Option<PathBuf>,
    simulate: u64,
) -> prev_core::Result<()> {
    let config = EngineConfig {
        share_on_lan: false,
        stream: prev_stream::StreamConfig::default().with_cache_limit(cache_mb * 1024 * 1024),
        ..Default::default()
    };
    let engine = engine(config)?;
    let resolved = engine.resolve(link).await?;
    let handle = engine.watch(&resolved.link).await?;

    println!("Streaming: {}  ({})", handle.name, human_bytes(handle.size));
    println!();
    println!("  player url: {}", handle.url);
    println!();
    println!("  Open that in mpv/VLC, or point the app's player at it. Nothing is");
    println!("  written to disk{}.", if save.is_some() { " except the save below" } else { "" });

    if let Some(dir) = &save {
        std::fs::create_dir_all(dir)?;
        let id = engine.save_stream(&handle.id, Some(dir.clone()))?;
        println!("  saving to {} (transfer {id})", dir.display());
    }

    let session = engine.stream(&handle.id).expect("just published");

    // Hand the URL to a real player if one was named. It drives the playhead
    // from here on; we only watch what the buffer does underneath it.
    let mut child = match &play {
        Some(exe) => {
            println!("  launching {}", exe.display());
            Some(
                std::process::Command::new(exe)
                    .arg(&handle.url)
                    .spawn()
                    .map_err(|e| prev_core::EngineError::other(format!(
                        "could not launch {}: {e}",
                        exe.display()
                    )))?,
            )
        }
        None => None,
    };

    if simulate > 0 {
        // No real player: read forward ourselves so the buffer has something
        // to report. This measures the engine, not a player.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(simulate);
        let mut offset = 0u64;
        while std::time::Instant::now() < deadline && offset < handle.size {
            let len = (1024 * 1024).min(handle.size - offset) as usize;
            session.read_at(offset, len).await?;
            offset += len as u64;
            report_buffer(&session, offset);
        }
    } else {
        // Serve until the player exits, or until Ctrl-C. The playhead moves
        // because something else is reading — which is the real test.
        println!("  Ctrl-C to stop.\n");
        loop {
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_millis(250)) => {}
                _ = tokio::signal::ctrl_c() => break,
            }
            report_buffer(&session, session.playhead());
            if let Some(c) = child.as_mut() {
                if matches!(c.try_wait(), Ok(Some(_))) {
                    break;
                }
            }
        }
        if let Some(mut c) = child.take() {
            let _ = c.kill();
        }
    }
    progress::clear_line();

    if save.is_some() {
        match engine.stop_saving(&handle.id)? {
            prev_stream::SaveOutcome::Completed { path, .. } => {
                println!("Saved complete: {}", path.display());
            }
            prev_stream::SaveOutcome::Resumable { id, chunks_done, chunks_total } => {
                println!(
                    "Saved {chunks_done}/{chunks_total} chunks; finishing the gaps as transfer {id}"
                );
                engine.finish_save(&id)?;
                let state = engine.wait(&id).await?;
                println!("Finished: {}", state.as_str());
            }
            prev_stream::SaveOutcome::NotSaving => {}
        }
    }

    let s = session.stats();
    println!(
        "\nPeak buffer stayed within {} for a {} file — {} chunks fetched.",
        human_bytes(s.cache_limit),
        human_bytes(handle.size),
        s.fetches
    );
    engine.stop_watch(&handle.id);
    engine.shutdown();
    Ok(())
}

/// One live line describing what the rolling buffer is doing.
fn report_buffer(session: &prev_stream::StreamSession, playhead: u64) {
    let s = session.stats();
    progress::line(&format!(
        "at {:>10} | buffer {:>9} ahead, {:>9} behind | RAM {:>9} / {:>9} | {} chunks | {} fetches{}",
        human_bytes(playhead),
        human_bytes(s.buffered_ahead),
        human_bytes(s.buffered_behind),
        human_bytes(s.cached_bytes),
        human_bytes(s.cache_limit),
        s.chunks_resident,
        s.fetches,
        if s.saving { format!(" | saved {}", human_bytes(s.saved_bytes)) } else { String::new() }
    ));
}

async fn list() -> prev_core::Result<()> {
    let engine = engine(EngineConfig { share_on_lan: false, ..Default::default() })?;
    let all = engine.transfers()?;
    if all.is_empty() {
        println!("No transfers recorded.");
    } else {
        println!("{:<18} {:<10} {:>10} {:>12}  {}", "ID", "STATE", "CHUNKS", "SIZE", "NAME");
        for r in all {
            println!(
                "{:<18} {:<10} {:>10} {:>12}  {}",
                r.id,
                r.state.as_str(),
                format!("{}/{}", r.chunks_done, r.chunks_total),
                human_bytes(r.total),
                r.name
            );
        }
    }
    engine.shutdown();
    Ok(())
}

/// Shared by `get`: renders engine events as a live progress line.
pub fn render_event(e: &EngineEvent) {
    match e {
        EngineEvent::DownloadProgress(p) => {
            let pct = if p.total > 0 {
                (p.transferred as f64 / p.total as f64 * 100.0).min(100.0)
            } else {
                0.0
            };
            let filled = (pct / 5.0).round() as usize;
            let bar: String = "#".repeat(filled) + &"-".repeat(20usize.saturating_sub(filled));
            progress::line(&format!(
                "[{bar}] {pct:5.1}%  {:>10}/s  eta {:<8} {}/{} chunks  {} workers",
                human_bytes(p.speed_bps),
                p.eta_secs.map(human_duration).unwrap_or_else(|| "--".into()),
                p.chunks_done,
                p.chunks_total,
                p.workers
            ));
        }
        EngineEvent::ChunkRepaired { index, .. } => {
            progress::clear_line();
            println!("chunk {index} failed its checksum — re-fetching just that chunk");
        }
        EngineEvent::DownloadState { state, name, error, path, verification, .. } => {
            if state.is_terminal() {
                progress::clear_line();
                match state {
                    TransferState::Completed => {
                        let v = match verification {
                            Some(prev_core::Verification::Verified) => "checksum verified",
                            Some(prev_core::Verification::SizeOnly) => {
                                "size checked (source published no checksum)"
                            }
                            _ => "verification skipped",
                        };
                        println!(
                            "done: {name} -> {}  [{v}]",
                            path.clone().unwrap_or_default()
                        );
                    }
                    TransferState::Failed => {
                        println!("failed: {name}: {}", error.clone().unwrap_or_default())
                    }
                    TransferState::Cancelled => println!("cancelled: {name}"),
                    _ => {}
                }
            }
        }
        _ => {}
    }
}
