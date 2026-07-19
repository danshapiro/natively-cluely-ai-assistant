// GATE 3 SPIKE — NON-PRODUCTION. Ported from native-module/src/speaker/windows.rs.
//!
//! ⚠️ NON-PRODUCTION. THROWAWAY SPIKE CODE. DO NOT SHIP.
//!
//! Question this spike answers (design `docs/designs/audio-device-auto-selection.md`,
//! Section 7, Gate 3): can N WASAPI loopback candidates, each paired with its own
//! silent shared-mode keepalive render client, run concurrently on Windows without
//! any candidate starving?
//!
//! The loopback-open sequence below (initialize a Render endpoint's IAudioClient
//! with `Direction::Capture` to trigger `AUDCLNT_STREAMFLAGS_LOOPBACK`, then read
//! via `IAudioCaptureClient`) is PORTED DIRECTLY from the proven, shipping
//! implementation in `native-module/src/speaker/windows.rs` (see the flow around
//! lines 252-341 there). Nothing about the loopback-capture path is invented here.
//!
//! The per-candidate silent keepalive render client is the fix `windows.rs`
//! documents (around lines 312-337) as the workaround for loopback-event
//! starvation but explicitly defers implementing (no keepalive exists anywhere in
//! the shipping codebase to port from). It is built here from the wasapi 0.13.0
//! crate's own documented, proven render API — `AudioClient::initialize_client`
//! with `Direction::Render`, `AudioClient::get_audiorenderclient`,
//! `AudioRenderClient::write_to_device` with `BufferFlags { silent: true, .. }` —
//! the same primitives `windows.rs` already uses for the capture side, applied to
//! render. No WASAPI call appears here that isn't already proven either in
//! `windows.rs` or in the wasapi crate's own public API.
//!
//! PASS: no candidate's capture-loopback frame count is starved to ~0 (i.e. the
//! keepalive is doing its job for every candidate) AND the candidate with the
//! clearly-highest peak-to-peak energy is the one the human played audio on
//! during the 15s window (human confirms; the program can only report which
//! candidate had the clearly-highest energy and by what margin).
//!
//! FALLBACK (Section 7, Gate 3) if this does not PASS: Windows speaker
//! auto-selection falls back to follow-OS-default — latch the `'default'`
//! sentinel / `DefaultOutputWatcher`, same as the macOS speaker path — instead of
//! racing loopback candidates. No parallel loopback discovery on the speaker side.
//!
//! Not covered by the repo's normal quality bar. Not kept in sync with the main
//! codebase. Never wire this into the shipping app.

use std::collections::VecDeque;
use std::error::Error;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use wasapi::{BufferFlags, DeviceCollection, Direction, SampleType, ShareMode, WaveFormat};

/// How long candidates run concurrently. The human must play audio on exactly
/// one output device somewhere during this window.
const RUN_SECONDS: u64 = 15;

/// A candidate's live measurements, updated from its capture thread and read
/// back on the main thread once the run window closes.
struct CandidateStats {
    /// Loopback-capture frames received (mono float32, so frame == sample).
    frames: u64,
    min_sample: f32,
    max_sample: f32,
    /// Keepalive-render frames written. Non-zero proves the keepalive client
    /// itself is alive and pumping silence, independent of whether loopback
    /// capture is receiving anything.
    keepalive_frames: u64,
}

impl CandidateStats {
    fn new() -> Self {
        CandidateStats {
            frames: 0,
            min_sample: 0.0,
            max_sample: 0.0,
            keepalive_frames: 0,
        }
    }

    fn peak_to_peak(&self) -> f32 {
        if self.frames == 0 {
            0.0
        } else {
            self.max_sample - self.min_sample
        }
    }
}

struct Candidate {
    id: String,
    name: String,
    stats: Arc<Mutex<CandidateStats>>,
}

/// Enumerate every Render endpoint. Mirrors `list_output_devices()` in
/// `windows.rs` but keeps the `wasapi::Device` handles (rather than converting
/// them to plain id/name strings) since each candidate needs its own `Device`
/// to open two independent `IAudioClient`s against.
fn enumerate_render_devices() -> Result<Vec<wasapi::Device>, Box<dyn Error>> {
    let collection = DeviceCollection::new(&Direction::Render)?;
    let count = collection.get_nbr_devices()?;
    let mut devices = Vec::new();
    for i in 0..count {
        if let Ok(device) = collection.get_device_at_index(i) {
            devices.push(device);
        }
    }
    Ok(devices)
}

/// Loopback-capture loop for one candidate. PORTED from
/// `SpeakerInput::capture_audio_loop` in `native-module/src/speaker/windows.rs`
/// (lines 252-341): open the Render endpoint's IAudioClient with
/// `Direction::Capture` (triggers WASAPI loopback), wait on the event handle,
/// drain the capture client into a deque, and convert 4-byte LE chunks to f32
/// samples. The only additions here are: (1) accumulate stats instead of
/// pushing to a ring buffer, and (2) obey `running` instead of a shutdown
/// mutex, since this spike has no `Drop`-driven teardown to mirror.
///
/// The `Device` is resolved by id INSIDE this function (on the thread that
/// will use it), not passed in from the caller -- exactly how `windows.rs`
/// itself does it (`capture_audio_loop` resolves its own device). This is not
/// optional style: `wasapi::Device` wraps a raw COM `IUnknown` pointer that is
/// `!Send`, so it cannot cross the `thread::spawn` boundary at all; only the
/// endpoint id (a `String`) can.
fn run_loopback_capture(
    device_id: &str,
    stats: Arc<Mutex<CandidateStats>>,
    running: Arc<AtomicBool>,
) -> Result<(), Box<dyn Error>> {
    // COM apartment state is per-OS-thread, not inherited from the thread
    // that spawned this one. Discovered live on Windows: omitting this call
    // makes every WASAPI call on this thread fail with
    // "CoInitialize has not been called" (0x800401F0).
    wasapi::initialize_mta()
        .ok()
        .ok_or("failed to initialize COM (MTA) on capture thread")?;
    let device = find_device_by_id(&Direction::Render, device_id)
        .ok_or("could not re-resolve device on capture thread")?;
    let mut audio_client = device.get_iaudioclient()?;
    let device_format = audio_client.get_mixformat()?;
    let actual_rate = device_format.get_samplespersec();
    let desired_format =
        WaveFormat::new(32, 32, &SampleType::Float, actual_rate as usize, 1, None);

    let (_def_time, min_time) = audio_client.get_periods()?;
    // For WASAPI loopback: device=Render, but initialize with Direction::Capture.
    // This triggers AUDCLNT_STREAMFLAGS_LOOPBACK, exactly as windows.rs does.
    audio_client.initialize_client(
        &desired_format,
        min_time,
        &Direction::Capture,
        &ShareMode::Shared,
        true,
    )?;
    let h_event = audio_client.set_get_eventhandle()?;
    let capture_client = audio_client.get_audiocaptureclient()?;
    audio_client.start_stream()?;

    while running.load(Ordering::Relaxed) {
        // Timeout is normal when no audio is playing on this endpoint (and,
        // absent a keepalive, would eventually starve entirely — that
        // starvation is exactly what this spike is checking for).
        if h_event.wait_for_event(3000).is_err() {
            continue;
        }

        let mut temp_queue: VecDeque<u8> = VecDeque::new();
        let bytes_per_frame: usize = 4; // 32-bit float, 1 channel
        if capture_client
            .read_from_device_to_deque(bytes_per_frame, &mut temp_queue)
            .is_err()
        {
            continue;
        }

        if temp_queue.is_empty() {
            continue;
        }

        let mut guard = stats.lock().unwrap();
        while temp_queue.len() >= 4 {
            let bytes = [
                temp_queue.pop_front().unwrap(),
                temp_queue.pop_front().unwrap(),
                temp_queue.pop_front().unwrap(),
                temp_queue.pop_front().unwrap(),
            ];
            let sample = f32::from_le_bytes(bytes);
            if guard.frames == 0 {
                guard.min_sample = sample;
                guard.max_sample = sample;
            } else {
                if sample < guard.min_sample {
                    guard.min_sample = sample;
                }
                if sample > guard.max_sample {
                    guard.max_sample = sample;
                }
            }
            guard.frames += 1;
        }
    }

    let _ = audio_client.stop_stream();
    Ok(())
}

/// Silent shared-mode Render keepalive for one candidate. This is the fix
/// `windows.rs` documents (lines 312-337) but does not implement — there is no
/// existing keepalive code to port. Built instead from the same wasapi 0.13.0
/// primitives `windows.rs` already proves work (`initialize_client`,
/// `set_get_eventhandle`, `start_stream`), applied to `Direction::Render` with
/// `get_audiorenderclient` / `write_to_device` in place of the capture-side
/// calls, and marked silent via `BufferFlags`. Continuously feeding
/// zero-filled, explicitly-silent buffers to the SAME endpoint keeps its
/// hardware clock/event signaling alive so the loopback capture above does not
/// starve when nothing else is rendering to it.
fn run_keepalive_render(
    device_id: &str,
    stats: Arc<Mutex<CandidateStats>>,
    running: Arc<AtomicBool>,
) -> Result<(), Box<dyn Error>> {
    // See matching comment in run_loopback_capture: COM apartment state is
    // per-OS-thread and must be initialized on this thread independently.
    wasapi::initialize_mta()
        .ok()
        .ok_or("failed to initialize COM (MTA) on keepalive thread")?;
    let device = find_device_by_id(&Direction::Render, device_id)
        .ok_or("could not re-resolve device on keepalive thread")?;
    let mut audio_client = device.get_iaudioclient()?;
    // Use the endpoint's own mix format directly (rather than re-deriving a
    // desired format) so the silent keepalive is guaranteed to be accepted in
    // shared mode regardless of the endpoint's native channel count.
    let device_format = audio_client.get_mixformat()?;
    let bytes_per_frame = device_format.get_blockalign() as usize;

    let (_def_time, min_time) = audio_client.get_periods()?;
    audio_client.initialize_client(
        &device_format,
        min_time,
        &Direction::Render,
        &ShareMode::Shared,
        true,
    )?;
    let h_event = audio_client.set_get_eventhandle()?;
    let render_client = audio_client.get_audiorenderclient()?;
    audio_client.start_stream()?;

    while running.load(Ordering::Relaxed) {
        let available_frames = audio_client.get_available_space_in_frames()?;
        if available_frames > 0 {
            let data = vec![0u8; available_frames as usize * bytes_per_frame];
            // BufferFlags does not implement Copy, so build a fresh one each
            // iteration rather than hoisting it out of the loop.
            let silent_flags = BufferFlags {
                data_discontinuity: false,
                silent: true,
                timestamp_error: false,
            };
            render_client.write_to_device(
                available_frames as usize,
                bytes_per_frame,
                &data,
                Some(silent_flags),
            )?;
            let mut guard = stats.lock().unwrap();
            guard.keepalive_frames += available_frames as u64;
        }

        if h_event.wait_for_event(3000).is_err() {
            continue;
        }
    }

    let _ = audio_client.stop_stream();
    Ok(())
}

fn main() {
    // COM apartment state is per-OS-thread. Discovered live on Windows: the
    // main thread must initialize COM before any DeviceCollection/IAudioClient
    // call, or enumeration fails immediately with "CoInitialize has not been
    // called" (0x800401F0). windows.rs doesn't need an equivalent call here
    // because it runs inside a Node native addon whose host process already
    // initializes COM; this standalone binary has no such host.
    if wasapi::initialize_mta().ok().is_none() {
        eprintln!("FATAL: failed to initialize COM (MTA) on main thread");
        std::process::exit(2);
    }

    let devices = match enumerate_render_devices() {
        Ok(devices) if !devices.is_empty() => devices,
        Ok(_) => {
            eprintln!("FATAL: no Render endpoints found during enumeration");
            std::process::exit(2);
        }
        Err(e) => {
            eprintln!("FATAL: failed to enumerate Render endpoints: {e}");
            std::process::exit(2);
        }
    };

    let mut candidates: Vec<Candidate> = Vec::new();
    let mut open_errors: Vec<String> = Vec::new();
    let running = Arc::new(AtomicBool::new(true));
    let mut handles: Vec<thread::JoinHandle<()>> = Vec::new();

    for device in devices {
        let id = device.get_id().unwrap_or_default();
        let name = device
            .get_friendlyname()
            .unwrap_or_else(|_| "<unknown device>".to_string());

        if id.is_empty() {
            open_errors.push(format!("{name}: no endpoint id, skipping"));
            continue;
        }

        let stats = Arc::new(Mutex::new(CandidateStats::new()));

        // HONESTY GATE: each thread re-resolves its own `Device` by id (see
        // `run_loopback_capture` / `run_keepalive_render` doc comments) because
        // `wasapi::Device` wraps a raw COM pointer and is `!Send` — it cannot
        // be constructed on this thread and handed across `thread::spawn`. If
        // a thread's internal resolve-or-open fails, it logs to stderr and
        // returns without touching `stats`, so that candidate's frame counts
        // stay at zero and it is correctly reported as starved below rather
        // than silently excluded from the run.
        let capture_stats = Arc::clone(&stats);
        let capture_running = Arc::clone(&running);
        let capture_id = id.clone();
        let capture_name = name.clone();
        let capture_handle = thread::spawn(move || {
            if let Err(e) = run_loopback_capture(&capture_id, capture_stats, capture_running) {
                eprintln!("[{capture_name}] loopback capture thread failed: {e}");
            }
        });

        let keepalive_stats = Arc::clone(&stats);
        let keepalive_running = Arc::clone(&running);
        let keepalive_id = id.clone();
        let keepalive_name = name.clone();
        let keepalive_handle = thread::spawn(move || {
            if let Err(e) = run_keepalive_render(&keepalive_id, keepalive_stats, keepalive_running) {
                eprintln!("[{keepalive_name}] keepalive render thread failed: {e}");
            }
        });

        handles.push(capture_handle);
        handles.push(keepalive_handle);
        candidates.push(Candidate { id, name, stats });
    }

    if candidates.is_empty() {
        eprintln!("ERRORS:");
        for e in &open_errors {
            eprintln!("  {e}");
        }
        println!("VERDICT: FAIL (no candidate opened both loopback capture and keepalive render)");
        return;
    }

    println!(
        "Running {} candidate(s) concurrently for {}s. Play audio on exactly ONE output device now.",
        candidates.len(),
        RUN_SECONDS
    );
    for c in &candidates {
        println!("  candidate: {} ({})", c.name, c.id);
    }

    thread::sleep(Duration::from_secs(RUN_SECONDS));
    running.store(false, Ordering::Relaxed);
    for handle in handles {
        let _ = handle.join();
    }

    println!("\nRESULTS:");
    let mut any_starved = false;
    let mut energies: Vec<(String, f32, u64, u64)> = Vec::new();
    for c in &candidates {
        let guard = c.stats.lock().unwrap();
        let p2p = guard.peak_to_peak();
        println!(
            "  {}: capture_frames={} keepalive_frames={} peak_to_peak={:.6}",
            c.name, guard.frames, guard.keepalive_frames, p2p
        );
        if guard.frames == 0 || guard.keepalive_frames == 0 {
            any_starved = true;
        }
        energies.push((c.name.clone(), p2p, guard.frames, guard.keepalive_frames));
    }

    if !open_errors.is_empty() {
        println!("\nOPEN ERRORS (candidates excluded from the run):");
        for e in &open_errors {
            println!("  {e}");
        }
    }

    // Determine which candidate has the clearly-highest energy: the program's
    // best automatable proxy for "this is the endpoint the human played audio
    // on." "Clearly highest" requires the top candidate's peak-to-peak to be
    // at least 3x the runner-up's -- a human must still visually confirm this
    // named candidate is the one they actually played on.
    energies.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap());
    let clearly_highest = if energies.len() == 1 {
        true
    } else if energies.len() >= 2 {
        let (top_name, top_energy, ..) = &energies[0];
        let (_, second_energy, ..) = &energies[1];
        let _ = top_name;
        *second_energy <= 0.0 || (*top_energy / second_energy.max(f32::EPSILON)) >= 3.0
    } else {
        false
    };

    if let Some((winner, energy, ..)) = energies.first() {
        println!(
            "\nHighest-energy candidate: {winner} (peak_to_peak={energy:.6}) -- confirm this is the device you played audio on."
        );
    }

    if any_starved {
        println!(
            "\nVERDICT: FAIL (at least one candidate received zero capture frames or zero keepalive frames -- starvation)"
        );
    } else if !clearly_highest {
        println!(
            "\nVERDICT: FAIL (no candidate's energy was clearly highest -- expected >=3x the runner-up; cannot confirm keepalive isn't masking the real signal)"
        );
    } else {
        println!(
            "\nVERDICT: PASS (no candidate starved and the highest-energy candidate is clearly separated from the rest -- confirm it matches the device you played audio on)"
        );
    }
}

/// Re-resolve a `Device` by endpoint id. Ported from `find_device_by_id` in
/// `native-module/src/speaker/windows.rs` (lines 83-97) -- needed here because
/// each candidate's two threads (capture + keepalive) each need their own
/// `Device`/`IAudioClient` pair, and `wasapi::Device` does not implement
/// `Clone`.
fn find_device_by_id(direction: &Direction, device_id: &str) -> Option<wasapi::Device> {
    let collection = DeviceCollection::new(direction).ok()?;
    let count = collection.get_nbr_devices().ok()?;
    for i in 0..count {
        if let Ok(device) = collection.get_device_at_index(i) {
            if let Ok(id) = device.get_id() {
                if id == device_id {
                    return Some(device);
                }
            }
        }
    }
    None
}
