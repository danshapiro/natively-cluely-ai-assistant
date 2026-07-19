// Ported logic
use crate::audio_config::{PROBE_PREROLL_SAMPLES, PROBE_RING_BUFFER_SAMPLES, RING_BUFFER_SAMPLES};
use anyhow::Result;
use ringbuf::{
    traits::{Producer, Split},
    HeapCons, HeapProd, HeapRb,
};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::Duration;
use tracing::error;
use wasapi::{
    get_default_device, BufferFlags, DeviceCollection, Direction, SampleType, ShareMode,
    WaveFormat,
};

struct WakerState {
    shutdown: bool,
}

pub struct SpeakerInput {
    device_id: Option<String>,
}

/// Result of the WASAPI device-resolution + open handshake, sent from the
/// capture thread back to `stream()` via `init_tx`. Carries not just the
/// sample rate but WHICH device actually opened, so callers (lib.rs -> JS)
/// can report ground truth instead of assuming the requested device was
/// honored. Root-caused incident: a stale persisted endpoint GUID made
/// `find_device_by_id` return None, capture silently opened the DEFAULT
/// device instead, and JS had no way to know -- it broadcast the requested
/// id as if it were the actual one for 3 days.
struct CaptureInit {
    sample_rate: u32,
    /// The WASAPI endpoint id of the device that was ACTUALLY opened.
    resolved_device_id: String,
    /// True when a concrete device id was requested but not found, and
    /// capture fell back to `get_default_device()` instead.
    used_fallback: bool,
}

pub struct SpeakerStream {
    consumer: Option<HeapCons<f32>>,
    waker_state: Arc<Mutex<WakerState>>,
    capture_thread: Option<thread::JoinHandle<()>>,
    actual_sample_rate: u32,
    data_ready: Arc<(Mutex<bool>, Condvar)>,
    resolved_device_id: String,
    used_fallback: bool,
}

impl SpeakerStream {
    pub fn sample_rate(&self) -> u32 {
        self.actual_sample_rate
    }

    pub fn take_consumer(&mut self) -> Option<HeapCons<f32>> {
        self.consumer.take()
    }

    pub fn data_ready_signal(&self) -> Arc<(Mutex<bool>, Condvar)> {
        self.data_ready.clone()
    }

    /// The WASAPI endpoint id that was ACTUALLY opened for capture. May
    /// differ from the id the caller requested -- see `used_fallback()`.
    pub fn resolved_device_id(&self) -> &str {
        &self.resolved_device_id
    }

    /// True if a concrete requested device id could not be found and
    /// capture silently opened the system default device instead.
    pub fn used_fallback(&self) -> bool {
        self.used_fallback
    }
}

// LIMITATION: We currently only capture from the eMultimedia/eConsole default
// render device (or a user-specified id). Many VoIP apps (Zoom, Teams, Discord,
// Meet) route audio to the eCommunications default — which the user can configure
// independently in Sound Settings. Loopback on the multimedia-default captures
// nothing while the meeting plays through the comms-default device. Adding
// eCommunications support requires raw windows-rs IMMDeviceEnumerator since
// wasapi 0.13 has no Role API. Tracked for follow-up.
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

pub fn list_output_devices() -> Result<Vec<(String, String)>> {
    let collection =
        DeviceCollection::new(&Direction::Render).map_err(|e| anyhow::anyhow!("{}", e))?;
    let count = collection
        .get_nbr_devices()
        .map_err(|e| anyhow::anyhow!("{}", e))?;
    let mut list = Vec::new();
    // Synthetic "follow the OS default" entry, mirroring microphone.rs's
    // list_input_devices() pattern exactly. Pre-fix, this list contained only
    // concrete WASAPI endpoint ids, so the Settings picker could never
    // represent "no explicit choice" \u2014 every selection (including whatever
    // happened to be first in the enumeration) got persisted as a pinned
    // endpoint id and silently defeated DefaultOutputWatcher's follow-default
    // behavior forever, even after the user changed their OS output device
    // (2026-07-17 incident). SpeakerInput::new() below already special-cases
    // the literal "default" id, so this entry is a real, working selection.
    list.push(("default".to_string(), "System Default".to_string()));

    for i in 0..count {
        if let Ok(device) = collection.get_device_at_index(i) {
            let id = device.get_id().unwrap_or_default();
            let name = device.get_friendlyname().unwrap_or_default();
            if !id.is_empty() {
                list.push((id, name));
            }
        }
    }
    Ok(list)
}

/// Returns the WASAPI device id of the current default render device on the
/// eMultimedia/eConsole role, or empty string on failure. JS polls this so the
/// SystemAudioCapture follows the user's output route when they switch
/// devices mid-meeting. Note: this still doesn't track the eCommunications
/// role separately (a known limitation tracked in find_device_by_id).
pub fn default_output_device_uid() -> String {
    match get_default_device(&Direction::Render) {
        Ok(dev) => dev.get_id().unwrap_or_default(),
        Err(_) => String::new(),
    }
}

impl SpeakerInput {
    pub fn new(device_id: Option<String>) -> Result<Self> {
        let device_id = device_id.filter(|id| !id.is_empty() && id != "default");
        Ok(Self { device_id })
    }

    /// Spawn the WASAPI capture thread and wait for it to report its real
    /// sample rate. Returns Err if init fails or times out, so callers can
    /// surface the failure to JS instead of silently degrading to a fake
    /// stream that produces zero samples.
    pub fn stream(self) -> Result<SpeakerStream> {
        let rb = HeapRb::<f32>::new(RING_BUFFER_SAMPLES);
        let (producer, consumer) = rb.split();

        let waker_state = Arc::new(Mutex::new(WakerState { shutdown: false }));
        let data_ready = Arc::new((Mutex::new(false), Condvar::new()));
        let (init_tx, init_rx) = mpsc::channel();

        let waker_clone = waker_state.clone();
        let data_ready_clone = data_ready.clone();
        let device_id = self.device_id;

        let capture_thread = thread::spawn(move || {
            if let Err(e) = Self::capture_audio_loop(
                producer,
                waker_clone,
                data_ready_clone,
                init_tx,
                device_id,
            ) {
                error!("Audio capture loop failed: {}", e);
            }
        });

        let init = match init_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(init)) => init,
            Ok(Err(e)) => {
                // Init failed. Tear down the thread we just spawned (it'll exit
                // on its own since capture_audio_loop already returned), then
                // bubble the error up to lib.rs which calls tsfn.call(Err(...)).
                if let Ok(mut state) = waker_state.lock() {
                    state.shutdown = true;
                }
                let _ = capture_thread.join();
                return Err(anyhow::anyhow!("WASAPI init failed: {}", e));
            }
            Err(_) => {
                if let Ok(mut state) = waker_state.lock() {
                    state.shutdown = true;
                }
                let _ = capture_thread.join();
                return Err(anyhow::anyhow!(
                    "WASAPI init timed out after 5s (no default render device, or device busy in exclusive mode)"
                ));
            }
        };

        if init.used_fallback {
            error!(
                "[SpeakerInput] Requested output device id not found; fell back to default device (resolved: {})",
                init.resolved_device_id
            );
        }

        Ok(SpeakerStream {
            consumer: Some(consumer),
            waker_state,
            capture_thread: Some(capture_thread),
            actual_sample_rate: init.sample_rate,
            data_ready,
            resolved_device_id: init.resolved_device_id,
            used_fallback: init.used_fallback,
        })
    }

    fn capture_audio_loop(
        mut producer: HeapProd<f32>,
        waker_state: Arc<Mutex<WakerState>>,
        data_ready: Arc<(Mutex<bool>, Condvar)>,
        init_tx: mpsc::Sender<Result<CaptureInit>>,
        device_id: Option<String>,
    ) -> Result<()> {
        let init_result = (|| -> Result<_> {
            // Resolve target render device. If the saved device_id is stale
            // (unplugged, renamed, fresh install with leftover settings) we
            // must NOT panic — fall through to the default. If even that
            // errors, propagate via ? so init_tx surfaces the failure to JS
            // instead of letting the thread die silently and leaving callers
            // with a fake 44100Hz stream that never produces samples.
            //
            // TRUTH: record which device ACTUALLY opened (resolved_device_id)
            // and whether that differs from the request (used_fallback), so
            // the caller can report ground truth instead of assuming the
            // requested id was honored. See CaptureInit doc comment.
            let (device, used_fallback) = match device_id.as_deref() {
                Some(id) if !id.is_empty() => match find_device_by_id(&Direction::Render, id) {
                    Some(d) => (d, false),
                    None => {
                        let d = get_default_device(&Direction::Render)
                            .map_err(|e| anyhow::anyhow!("device '{}' not found and default lookup failed: {}", id, e))?;
                        (d, true)
                    }
                },
                _ => {
                    let d = get_default_device(&Direction::Render)
                        .map_err(|e| anyhow::anyhow!("default render device unavailable: {}", e))?;
                    (d, false)
                }
            };
            let resolved_device_id = device.get_id().unwrap_or_default();

            let mut audio_client = device
                .get_iaudioclient()
                .map_err(|e| anyhow::anyhow!("{}", e))?;
            let device_format = audio_client
                .get_mixformat()
                .map_err(|e| anyhow::anyhow!("{}", e))?;
            let actual_rate = device_format.get_samplespersec();
            let desired_format =
                WaveFormat::new(32, 32, &SampleType::Float, actual_rate as usize, 1, None);

            let (_def_time, min_time) = audio_client
                .get_periods()
                .map_err(|e| anyhow::anyhow!("{}", e))?;
            // For WASAPI loopback: device=Render, but initialize with Direction::Capture
            // This triggers AUDCLNT_STREAMFLAGS_LOOPBACK flag in wasapi
            audio_client
                .initialize_client(
                    &desired_format,
                    min_time,
                    &Direction::Capture,
                    &ShareMode::Shared,
                    true,
                )
                .map_err(|e| anyhow::anyhow!("{}", e))?;
            let h_event = audio_client
                .set_get_eventhandle()
                .map_err(|e| anyhow::anyhow!("{}", e))?;
            let render_client = audio_client
                .get_audiocaptureclient()
                .map_err(|e| anyhow::anyhow!("{}", e))?;
            audio_client
                .start_stream()
                .map_err(|e| anyhow::anyhow!("{}", e))?;

            Ok((
                h_event,
                render_client,
                actual_rate,
                audio_client,
                resolved_device_id,
                used_fallback,
            ))
        })();

        match init_result {
            Ok((h_event, render_client, sample_rate, audio_client, resolved_device_id, used_fallback)) => {
                let _ = init_tx.send(Ok(CaptureInit {
                    sample_rate,
                    resolved_device_id,
                    used_fallback,
                }));
                loop {
                    {
                        let state = waker_state.lock().unwrap();
                        if state.shutdown {
                            let _ = audio_client.stop_stream();
                            break;
                        }
                    }

                    // Timeout is normal when no audio is playing — WASAPI loopback
                    // doesn't fire events during silence. Just continue waiting.
                    //
                    // FOLLOW-UP (deferred, not implemented here): confirmed secondary
                    // bug — event-driven WASAPI loopback with no keepalive can starve
                    // (sessions freeze mid-call, or dead-start for tens of seconds)
                    // because the render endpoint stops signaling h_event when nothing
                    // else is actively rendering to it. The standard fix is a second,
                    // silent, shared-mode RENDER IAudioClient opened on the same
                    // endpoint, continuously fed zero-filled buffers to keep the
                    // hardware clock/event signaling alive alongside this loopback
                    // capture. Deferred out of this change because it requires a new
                    // concurrent IAudioClient + its own buffer-pump loop/thread with
                    // lifetime tied to this one, cannot be compiled or tested in this
                    // (WSL/Linux) environment at all, and the priority-1-3 truth/
                    // validation/forensics fixes above must not be put at risk by a
                    // larger, unverifiable change riding along with them.
                    if h_event.wait_for_event(3000).is_err() {
                        continue;
                    }

                    let mut temp_queue = VecDeque::new();
                    // bytes_per_frame for 32-bit float mono = 4 bytes
                    let bytes_per_frame: usize = 4; // 32-bit float, 1 channel
                    if let Err(e) =
                        render_client.read_from_device_to_deque(bytes_per_frame, &mut temp_queue)
                    {
                        error!("Failed to read audio data: {}", e);
                        continue;
                    }

                    if temp_queue.is_empty() {
                        continue;
                    }

                    let mut samples = Vec::with_capacity(temp_queue.len() / 4);
                    while temp_queue.len() >= 4 {
                        let bytes = [
                            temp_queue.pop_front().unwrap(),
                            temp_queue.pop_front().unwrap(),
                            temp_queue.pop_front().unwrap(),
                            temp_queue.pop_front().unwrap(),
                        ];
                        let sample = f32::from_le_bytes(bytes);
                        samples.push(sample);
                    }

                    if !samples.is_empty() {
                        let _ = producer.push_slice(&samples);

                        // Signal data ready
                        let (lock, cvar) = &*data_ready;
                        let mut ready = lock.lock().unwrap();
                        *ready = true;
                        cvar.notify_all();
                    }
                }
            }
            Err(e) => {
                let _ = init_tx.send(Err(e));
            }
        }
        Ok(())
    }
}

// Implement Drop to stop the thread
impl Drop for SpeakerStream {
    fn drop(&mut self) {
        if let Ok(mut state) = self.waker_state.lock() {
            state.shutdown = true;
        }
        if let Some(handle) = self.capture_thread.take() {
            let _ = handle.join();
        }
    }
}

// ==========================================================================
// PROBE MODE loopback + per-candidate keepalive (design Section 2/7 gate 3)
// ==========================================================================
//
// Gated on POC Gate 3, which PASSed (see
// docs/plans/2026-07-19-audio-auto-selection-phase1-poc-gates.md and
// docs/designs/audio-device-auto-selection.md Section 7 item 3 / Open
// Questions): 5 render-loopback candidates ran concurrently for 15s each
// with its own silent keepalive render client, none starved, and the
// playing device was clearly separated by energy. This is the production
// implementation of that proven pattern (also ported standalone for the
// gate spike at tools/poc/gate3-loopback-keepalive/src/main.rs).
//
// `SpeakerProbe` mirrors `MicProbe`'s energy_recent/take_buffered surface
// (native-module/src/microphone.rs) so higher-level candidate-selection
// logic can treat mic and speaker probes identically, but sources samples
// from WASAPI loopback capture on a Render endpoint instead of cpal input.
// It writes into its own `PROBE_RING_BUFFER_SAMPLES` ring -- separate from
// `SpeakerStream`'s pipeline ring above -- and never touches the DSP/STT
// pipeline.
//
// Crucially, `SpeakerProbe` also owns a silent, shared-mode RENDER
// `IAudioClient` on the SAME endpoint its loopback capture opened: this is
// the starvation fix `capture_audio_loop` above documents but defers (see
// its FOLLOW-UP comment at :315-328) -- continuously feeding zero-filled
// buffers keeps the endpoint's hardware clock/event signaling alive so the
// loopback capture does not stall when nothing else is actively rendering
// to the device.

/// Fixed-size circular buffer backing `SpeakerProbe`.
///
/// Continuously overwrites the oldest sample as new ones arrive -- silence
/// overwrites for free, so the probe can run indefinitely with fixed memory
/// and no consumer ever needing to drain it. Mirrors `ProbeRing` in
/// `native-module/src/microphone.rs` (duplicated here rather than shared,
/// since this module is Windows-only and self-contained).
struct ProbeRing {
    buffer: Vec<f32>,
    /// Index the NEXT sample will be written to.
    write_pos: usize,
    /// True once `write_pos` has wrapped at least once (buffer fully populated).
    filled: bool,
}

impl ProbeRing {
    fn new(capacity: usize) -> Self {
        assert!(capacity > 0, "ProbeRing capacity must be > 0");
        Self {
            buffer: vec![0.0; capacity],
            write_pos: 0,
            filled: false,
        }
    }

    fn push(&mut self, sample: f32) {
        let len = self.buffer.len();
        self.buffer[self.write_pos] = sample;
        self.write_pos += 1;
        if self.write_pos == len {
            self.write_pos = 0;
            self.filled = true;
        }
    }

    /// How many valid (written) samples currently live in the buffer.
    fn len(&self) -> usize {
        if self.filled {
            self.buffer.len()
        } else {
            self.write_pos
        }
    }

    /// Return the most recent `frames` samples in chronological order
    /// (oldest first). Returns fewer than `frames` if the ring hasn't been
    /// filled that much yet.
    fn recent(&self, frames: usize) -> Vec<f32> {
        let available = self.len();
        let frames = frames.min(available);
        let cap = self.buffer.len();
        let mut out = Vec::with_capacity(frames);
        for i in 0..frames {
            let idx = (self.write_pos + cap - frames + i) % cap;
            out.push(self.buffer[idx]);
        }
        out
    }
}

/// Root-mean-square of a sample slice. Returns 0.0 for an empty slice.
fn rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum_sq: f32 = samples.iter().map(|s| s * s).sum();
    (sum_sq / samples.len() as f32).sqrt()
}

/// Pure windowing/clamping core of `SpeakerProbe::take_buffered`. Operates on
/// an already-locked `ProbeRing` and the sample counter value observed under
/// that same lock, so it is trivially unit-testable without a real WASAPI
/// device. Mirrors `preroll_window` in `native-module/src/microphone.rs`.
///
/// Returns `(samples, start_index)` where `samples` is the contiguous,
/// chronologically-ordered PCM run and `start_index` is the monotonic
/// sample-counter value of `samples[0]`.
fn preroll_window(ring: &ProbeRing, total_written: u64, latch_index: u64) -> (Vec<f32>, u64) {
    if total_written == 0 {
        return (Vec::new(), 0);
    }

    let ring_len = ring.len() as u64;
    let earliest_available = total_written.saturating_sub(ring_len);
    let latest_available = total_written - 1;

    let requested_start = latch_index.saturating_sub(PROBE_PREROLL_SAMPLES as u64);
    let start_index = requested_start.max(earliest_available);
    let end_index = latch_index.min(latest_available);

    if end_index < start_index {
        return (Vec::new(), start_index);
    }

    let count = (end_index - start_index + 1) as usize;
    let back_from_latest = (latest_available - end_index) as usize;

    let recent_all = ring.recent(back_from_latest + count);
    let take = count.min(recent_all.len());

    (recent_all[..take].to_vec(), start_index)
}

/// Result of the probe-mode WASAPI loopback init handshake, sent from the
/// probe capture thread back to `SpeakerProbe::new()` via `init_tx`. Scoped
/// to probe-mode only -- kept separate from `CaptureInit` above, which
/// carries the pipeline `SpeakerStream`'s fallback-tracking fields that
/// probe mode doesn't need.
struct ProbeCaptureInit {
    sample_rate: u32,
    resolved_device_id: String,
}

/// Probe-mode speaker sensor. PROBE MODE: no DSP, no STT feed. Opens a
/// WASAPI loopback capture on a Render endpoint (or the system default if
/// no device id is given) plus its own silent keepalive render client on
/// that same endpoint, continuously overwriting the oldest samples in a
/// `PROBE_RING_BUFFER_SAMPLES` ring. Exposes the same energy_recent /
/// take_buffered surface as `MicProbe` (native-module/src/microphone.rs) so
/// higher-level candidate-selection logic can treat mic and speaker probes
/// uniformly. It never pushes into `SpeakerStream`'s pipeline consumer and
/// never touches the DSP thread.
pub struct SpeakerProbe {
    ring: Arc<Mutex<ProbeRing>>,
    sample_index: Arc<AtomicU64>,
    shutdown: Arc<AtomicBool>,
    capture_thread: Option<thread::JoinHandle<()>>,
    keepalive_thread: Option<thread::JoinHandle<()>>,
    sample_rate: u32,
    resolved_device_id: String,
}

impl SpeakerProbe {
    /// Open a probe-mode loopback capture on the given render device id (or
    /// the system default render device if `None`), plus its own silent
    /// keepalive render client on the same resolved endpoint. Follows the
    /// same device-resolution convention as `SpeakerInput::new` (the
    /// literal `"default"` id, like an empty id, means "use system default").
    pub fn new(device_id: Option<String>) -> Result<Self> {
        let device_id = device_id.filter(|id| !id.is_empty() && id != "default");

        let ring = Arc::new(Mutex::new(ProbeRing::new(PROBE_RING_BUFFER_SAMPLES)));
        let sample_index = Arc::new(AtomicU64::new(0));
        let shutdown = Arc::new(AtomicBool::new(false));
        let (init_tx, init_rx) = mpsc::channel();

        let capture_ring = ring.clone();
        let capture_sample_index = sample_index.clone();
        let capture_shutdown = shutdown.clone();

        let capture_thread = thread::spawn(move || {
            if let Err(e) = Self::probe_capture_loop(
                device_id,
                capture_ring,
                capture_sample_index,
                capture_shutdown,
                init_tx,
            ) {
                error!("[SpeakerProbe] loopback capture loop failed: {}", e);
            }
        });

        let init = match init_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(init)) => init,
            Ok(Err(e)) => {
                shutdown.store(true, Ordering::SeqCst);
                let _ = capture_thread.join();
                return Err(anyhow::anyhow!("Probe WASAPI loopback init failed: {}", e));
            }
            Err(_) => {
                shutdown.store(true, Ordering::SeqCst);
                let _ = capture_thread.join();
                return Err(anyhow::anyhow!(
                    "Probe WASAPI loopback init timed out after 5s (no default render device, or device busy)"
                ));
            }
        };

        // Own silent keepalive render client on the SAME resolved endpoint --
        // the starvation fix documented (but deferred) at
        // capture_audio_loop's FOLLOW-UP comment above, confirmed viable by
        // POC Gate 3.
        let keepalive_shutdown = shutdown.clone();
        let keepalive_device_id = init.resolved_device_id.clone();
        let keepalive_thread = thread::spawn(move || {
            if let Err(e) = Self::keepalive_render_loop(keepalive_device_id, keepalive_shutdown) {
                error!("[SpeakerProbe] keepalive render loop failed: {}", e);
            }
        });

        Ok(Self {
            ring,
            sample_index,
            shutdown,
            capture_thread: Some(capture_thread),
            keepalive_thread: Some(keepalive_thread),
            sample_rate: init.sample_rate,
            resolved_device_id: init.resolved_device_id,
        })
    }

    /// PROBE MODE loopback + per-candidate keepalive (design Section 2/7 gate 3)
    ///
    /// Mirrors `SpeakerInput::capture_audio_loop` above -- open the Render
    /// endpoint's `IAudioClient` with `Direction::Capture` to trigger WASAPI
    /// loopback -- but writes samples into the probe's `ProbeRing` plus a
    /// monotonic sample counter instead of the pipeline's lock-free
    /// producer, and never signals the DSP condvar.
    fn probe_capture_loop(
        device_id: Option<String>,
        ring: Arc<Mutex<ProbeRing>>,
        sample_index: Arc<AtomicU64>,
        shutdown: Arc<AtomicBool>,
        init_tx: mpsc::Sender<Result<ProbeCaptureInit>>,
    ) -> Result<()> {
        let init_result = (|| -> Result<_> {
            let device = match device_id.as_deref() {
                Some(id) if !id.is_empty() => find_device_by_id(&Direction::Render, id)
                    .ok_or_else(|| anyhow::anyhow!("device '{}' not found", id))?,
                _ => get_default_device(&Direction::Render)
                    .map_err(|e| anyhow::anyhow!("default render device unavailable: {}", e))?,
            };
            let resolved_device_id = device.get_id().unwrap_or_default();

            let mut audio_client = device
                .get_iaudioclient()
                .map_err(|e| anyhow::anyhow!("{}", e))?;
            let device_format = audio_client
                .get_mixformat()
                .map_err(|e| anyhow::anyhow!("{}", e))?;
            let actual_rate = device_format.get_samplespersec();
            let desired_format =
                WaveFormat::new(32, 32, &SampleType::Float, actual_rate as usize, 1, None);

            let (_def_time, min_time) = audio_client
                .get_periods()
                .map_err(|e| anyhow::anyhow!("{}", e))?;
            // For WASAPI loopback: device=Render, but initialize with
            // Direction::Capture. This triggers AUDCLNT_STREAMFLAGS_LOOPBACK,
            // exactly as capture_audio_loop above does.
            audio_client
                .initialize_client(
                    &desired_format,
                    min_time,
                    &Direction::Capture,
                    &ShareMode::Shared,
                    true,
                )
                .map_err(|e| anyhow::anyhow!("{}", e))?;
            let h_event = audio_client
                .set_get_eventhandle()
                .map_err(|e| anyhow::anyhow!("{}", e))?;
            let capture_client = audio_client
                .get_audiocaptureclient()
                .map_err(|e| anyhow::anyhow!("{}", e))?;
            audio_client
                .start_stream()
                .map_err(|e| anyhow::anyhow!("{}", e))?;

            Ok((
                h_event,
                capture_client,
                actual_rate,
                audio_client,
                resolved_device_id,
            ))
        })();

        match init_result {
            Ok((h_event, capture_client, sample_rate, audio_client, resolved_device_id)) => {
                let _ = init_tx.send(Ok(ProbeCaptureInit {
                    sample_rate,
                    resolved_device_id,
                }));

                loop {
                    if shutdown.load(Ordering::SeqCst) {
                        let _ = audio_client.stop_stream();
                        break;
                    }

                    // Timeout is normal absent a keepalive; with this probe's
                    // own per-candidate keepalive render client running
                    // alongside this loop (POC Gate 3 confirmed), the
                    // endpoint keeps signaling even when nothing else is
                    // actively rendering to it.
                    if h_event.wait_for_event(3000).is_err() {
                        continue;
                    }

                    let mut temp_queue = VecDeque::new();
                    let bytes_per_frame: usize = 4; // 32-bit float, 1 channel
                    if let Err(e) =
                        capture_client.read_from_device_to_deque(bytes_per_frame, &mut temp_queue)
                    {
                        error!("[SpeakerProbe] Failed to read audio data: {}", e);
                        continue;
                    }

                    if temp_queue.is_empty() {
                        continue;
                    }

                    let mut count: u64 = 0;
                    if let Ok(mut ring) = ring.lock() {
                        while temp_queue.len() >= 4 {
                            let bytes = [
                                temp_queue.pop_front().unwrap(),
                                temp_queue.pop_front().unwrap(),
                                temp_queue.pop_front().unwrap(),
                                temp_queue.pop_front().unwrap(),
                            ];
                            ring.push(f32::from_le_bytes(bytes));
                            count += 1;
                        }
                    }
                    if count > 0 {
                        sample_index.fetch_add(count, Ordering::Relaxed);
                    }
                }
            }
            Err(e) => {
                let _ = init_tx.send(Err(e));
            }
        }
        Ok(())
    }

    /// PROBE MODE loopback + per-candidate keepalive (design Section 2/7 gate 3)
    ///
    /// Silent shared-mode Render keepalive for this probe's endpoint -- the
    /// starvation fix `capture_audio_loop` above documents but defers (see
    /// its FOLLOW-UP comment at :315-328), confirmed viable by POC Gate 3.
    /// Continuously feeds zero-filled, explicitly-silent buffers to the SAME
    /// endpoint the loopback capture above opened, so the hardware
    /// clock/event signaling stays alive when nothing else is actively
    /// rendering to it.
    fn keepalive_render_loop(device_id: String, shutdown: Arc<AtomicBool>) -> Result<()> {
        let device = find_device_by_id(&Direction::Render, &device_id)
            .ok_or_else(|| anyhow::anyhow!("keepalive: device '{}' not found", device_id))?;
        let mut audio_client = device
            .get_iaudioclient()
            .map_err(|e| anyhow::anyhow!("{}", e))?;
        // Use the endpoint's own mix format directly (rather than re-deriving
        // a desired format) so the silent keepalive is guaranteed to be
        // accepted in shared mode regardless of the endpoint's native
        // channel count.
        let device_format = audio_client
            .get_mixformat()
            .map_err(|e| anyhow::anyhow!("{}", e))?;
        let bytes_per_frame = device_format.get_blockalign() as usize;

        let (_def_time, min_time) = audio_client
            .get_periods()
            .map_err(|e| anyhow::anyhow!("{}", e))?;
        audio_client
            .initialize_client(
                &device_format,
                min_time,
                &Direction::Render,
                &ShareMode::Shared,
                true,
            )
            .map_err(|e| anyhow::anyhow!("{}", e))?;
        let h_event = audio_client
            .set_get_eventhandle()
            .map_err(|e| anyhow::anyhow!("{}", e))?;
        let render_client = audio_client
            .get_audiorenderclient()
            .map_err(|e| anyhow::anyhow!("{}", e))?;
        audio_client
            .start_stream()
            .map_err(|e| anyhow::anyhow!("{}", e))?;

        while !shutdown.load(Ordering::SeqCst) {
            let available_frames = audio_client
                .get_available_space_in_frames()
                .map_err(|e| anyhow::anyhow!("{}", e))?;
            if available_frames > 0 {
                let data = vec![0u8; available_frames as usize * bytes_per_frame];
                // BufferFlags does not implement Copy, so build a fresh one
                // each iteration rather than hoisting it out of the loop.
                let silent_flags = BufferFlags {
                    data_discontinuity: false,
                    silent: true,
                    timestamp_error: false,
                };
                render_client
                    .write_to_device(
                        available_frames as usize,
                        bytes_per_frame,
                        &data,
                        Some(silent_flags),
                    )
                    .map_err(|e| anyhow::anyhow!("{}", e))?;
            }

            if h_event.wait_for_event(3000).is_err() {
                continue;
            }
        }

        let _ = audio_client.stop_stream();
        Ok(())
    }

    /// The WASAPI endpoint id this probe actually opened.
    pub fn resolved_device_id(&self) -> &str {
        &self.resolved_device_id
    }

    /// Get the loopback-capture sample rate.
    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    /// Monotonic count of samples written since the probe was opened.
    pub fn sample_index(&self) -> u64 {
        self.sample_index.load(Ordering::Relaxed)
    }

    /// Multi-frame RMS energy over the most recent `frames` samples. Same
    /// surface as `MicProbe::energy_recent` (native-module/src/microphone.rs).
    pub fn energy_recent(&self, frames: usize) -> f32 {
        let ring = self
            .ring
            .lock()
            .expect("ProbeRing mutex poisoned in energy_recent");
        rms(&ring.recent(frames))
    }

    /// Atomic pre-roll handoff -- same surface as `MicProbe::take_buffered`.
    /// Given the winning latch's sample index, returns one contiguous,
    /// monotonically-numbered PCM run spanning
    /// `[latch_index - PROBE_PREROLL_SAMPLES, latch_index)`, clamped to the
    /// earliest sample still retained in the ring and to the latest sample
    /// actually written, plus the starting sample index of that run.
    pub fn take_buffered(&self, latch_index: u64) -> (Vec<f32>, u64) {
        let ring = self
            .ring
            .lock()
            .expect("ProbeRing mutex poisoned in take_buffered");
        let total_written = self.sample_index.load(Ordering::Relaxed);
        preroll_window(&ring, total_written, latch_index)
    }
}

impl Drop for SpeakerProbe {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        if let Some(handle) = self.capture_thread.take() {
            let _ = handle.join();
        }
        if let Some(handle) = self.keepalive_thread.take() {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
mod probe_tests {
    use super::{preroll_window, rms, ProbeRing};

    #[test]
    fn probe_ring_recent_returns_all_samples_before_full() {
        let mut ring = ProbeRing::new(8);
        ring.push(1.0);
        ring.push(2.0);
        ring.push(3.0);
        assert_eq!(ring.recent(8), vec![1.0, 2.0, 3.0]);
        assert_eq!(ring.len(), 3);
    }

    #[test]
    fn probe_ring_overwrites_oldest_samples_when_full() {
        let mut ring = ProbeRing::new(4);
        for s in [1.0, 2.0, 3.0, 4.0, 5.0, 6.0] {
            ring.push(s);
        }
        assert_eq!(ring.len(), 4);
        assert_eq!(ring.recent(4), vec![3.0, 4.0, 5.0, 6.0]);
    }

    #[test]
    fn probe_ring_recent_returns_chronological_order() {
        let mut ring = ProbeRing::new(5);
        for s in [10.0, 20.0, 30.0, 40.0, 50.0, 60.0, 70.0] {
            ring.push(s);
        }
        assert_eq!(ring.recent(3), vec![50.0, 60.0, 70.0]);
        assert_eq!(ring.recent(5), vec![30.0, 40.0, 50.0, 60.0, 70.0]);
    }

    #[test]
    fn probe_ring_recent_caps_at_available_samples() {
        let mut ring = ProbeRing::new(100);
        ring.push(1.0);
        ring.push(2.0);
        assert_eq!(ring.recent(50), vec![1.0, 2.0]);
    }

    #[test]
    #[should_panic(expected = "ProbeRing capacity must be > 0")]
    fn probe_ring_rejects_zero_capacity() {
        ProbeRing::new(0);
    }

    #[test]
    fn rms_of_silence_is_zero() {
        let silence = vec![0.0_f32; 100];
        assert_eq!(rms(&silence), 0.0);
    }

    #[test]
    fn rms_of_empty_slice_is_zero() {
        let empty: Vec<f32> = Vec::new();
        assert_eq!(rms(&empty), 0.0);
    }

    #[test]
    fn rms_computes_expected_value_for_known_samples() {
        // RMS of [3, 4] = sqrt((9 + 16) / 2) = sqrt(12.5) ~= 3.535534
        let samples = [3.0_f32, 4.0];
        let expected = (12.5_f32).sqrt();
        assert!((rms(&samples) - expected).abs() < 1e-6);
    }

    // -- take_buffered() atomic pre-roll handoff -----------------------
    //
    // `preroll_window` is the pure, testable core of
    // `SpeakerProbe::take_buffered`: it takes an already-locked `ProbeRing`
    // plus the sample counter value observed under that same lock, so these
    // tests exercise the exact windowing/clamping logic without needing a
    // real WASAPI device.

    #[test]
    fn preroll_window_returns_contiguous_run_with_full_preroll_available() {
        let capacity = super::PROBE_PREROLL_SAMPLES + 5_000;
        let mut ring = ProbeRing::new(capacity);
        let total_written: u64 = super::PROBE_PREROLL_SAMPLES as u64 + 1_000;
        for i in 0..total_written {
            ring.push(i as f32);
        }

        let latch_index = total_written;
        let (samples, start_index) = preroll_window(&ring, total_written, latch_index);

        let expected_start = latch_index - super::PROBE_PREROLL_SAMPLES as u64;
        assert_eq!(start_index, expected_start);
        assert_eq!(samples.len(), (latch_index - expected_start) as usize);
        assert_eq!(samples.first().copied(), Some(expected_start as f32));
        assert_eq!(samples.last().copied(), Some((latch_index - 1) as f32));
        for (i, &v) in samples.iter().enumerate() {
            assert_eq!(v, (expected_start + i as u64) as f32, "seam at offset {i}");
        }
    }

    #[test]
    fn preroll_window_clamps_to_ring_wraparound_when_history_overwritten() {
        let mut ring = ProbeRing::new(10);
        let total_written: u64 = 30;
        for i in 0..total_written {
            ring.push(i as f32);
        }
        let latch_index = 25u64;

        let (samples, start_index) = preroll_window(&ring, total_written, latch_index);

        // earliest_available = total_written - ring.len() = 30 - 10 = 20
        assert_eq!(start_index, 20);
        assert_eq!(samples, vec![20.0, 21.0, 22.0, 23.0, 24.0, 25.0]);
    }

    #[test]
    fn preroll_window_clamps_to_buffer_start_near_beginning_of_capture() {
        let mut ring = ProbeRing::new(100);
        let total_written: u64 = 5;
        for i in 0..total_written {
            ring.push(i as f32);
        }
        let latch_index = 4u64;

        let (samples, start_index) = preroll_window(&ring, total_written, latch_index);

        assert_eq!(start_index, 0);
        assert_eq!(samples, vec![0.0, 1.0, 2.0, 3.0, 4.0]);
    }

    #[test]
    fn preroll_window_returns_empty_when_nothing_written_yet() {
        let ring = ProbeRing::new(10);
        let (samples, start_index) = preroll_window(&ring, 0, 0);
        assert!(samples.is_empty());
        assert_eq!(start_index, 0);
    }

    #[test]
    fn preroll_window_clamps_end_when_latch_index_beyond_total_written() {
        let mut ring = ProbeRing::new(50);
        let total_written: u64 = 10;
        for i in 0..total_written {
            ring.push(i as f32);
        }
        let latch_index = 1_000u64;

        let (samples, start_index) = preroll_window(&ring, total_written, latch_index);

        assert_eq!(start_index, 0);
        assert_eq!(samples, (0..10).map(|i| i as f32).collect::<Vec<f32>>());
    }
}
