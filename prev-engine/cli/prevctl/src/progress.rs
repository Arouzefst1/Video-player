//! Single-line terminal progress, and the event sink that feeds it.

use prev_core::{EngineEvent, EventSink};
use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

static LAST_LEN: AtomicUsize = AtomicUsize::new(0);

/// Overwrite the current line, padding out whatever was longer before it.
pub fn line(text: &str) {
    let prev = LAST_LEN.swap(text.len(), Ordering::Relaxed);
    let pad = prev.saturating_sub(text.len());
    print!("\r{text}{}", " ".repeat(pad));
    let _ = std::io::stdout().flush();
}

pub fn clear_line() {
    let prev = LAST_LEN.swap(0, Ordering::Relaxed);
    if prev > 0 {
        print!("\r{}\r", " ".repeat(prev));
        let _ = std::io::stdout().flush();
    }
}

pub fn sink() -> EventSink {
    Arc::new(|e: EngineEvent| crate::render_event(&e))
}

/// A sink that stays silent — used by the self-test, which prints its own
/// report and would otherwise interleave with the progress line.
pub fn quiet_sink() -> EventSink {
    Arc::new(|_| {})
}
