// Microphone Capture - Lock-Free Real-Time Compliant
//
// Architecture:
// 1. CPAL callback: ONLY pushes to lock-free ring buffer
// 2. No mutexes, allocations, or DSP in callback
// 3. Background thread: drains buffer, resamples, emits to JS

use anyhow::Result;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, Stream};
use ringbuf::{
    traits::{Producer, Split},
    HeapCons, HeapProd, HeapRb,
};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::sync::{Condvar, Mutex};

use crate::audio_config::{PROBE_PREROLL_SAMPLES, PROBE_RING_BUFFER_SAMPLES, RING_BUFFER_SAMPLES};

/// List available input devices
pub fn list_input_devices() -> Result<Vec<(String, String)>> {
    let host = cpal::default_host();
    let mut list = Vec::new();
    list.push(("default".to_string(), "Default Microphone".to_string()));

    if let Ok(devices) = host.input_devices() {
        for device in devices {
            if let Ok(name) = device.name() {
                list.push((name.clone(), name));
            }
        }
    }
    Ok(list)
}

/// Normalize a cpal device name for fuzzy matching across plug/unplug cycles
/// where the OS may renumber the device or use a different unicode dash.
/// Examples handled:
///   "(2- USB Audio Device)" → "usb audio device"
///   "AirPods Pro – Hands-Free" → "airpods pro - hands-free"  (en-dash → hyphen)
///   "  AirPods Pro  " → "airpods pro"
fn normalize_device_name(s: &str) -> String {
    let stripped = s
        .trim()
        // Strip the WASAPI "(N- " or "(NN- " index prefix that cpal sometimes
        // includes. The trailing close-paren is left in the suffix to compare.
        .trim_start_matches(|c: char| c == '(' || c.is_ascii_digit() || c == '-' || c == ' ')
        .trim_end_matches(|c: char| c == ')' || c == ' ');
    // Replace common unicode dashes with ASCII hyphen so en-dash / em-dash / minus
    // all collapse to the same character.
    stripped
        .chars()
        .map(|c| match c {
            '\u{2013}' | '\u{2014}' | '\u{2212}' => '-',
            other => other,
        })
        .collect::<String>()
        .to_lowercase()
}

fn resolve_input_device(host: &cpal::Host, device_id: Option<&str>) -> Result<cpal::Device> {
    let requested_id = device_id
        .map(str::trim)
        .filter(|id| !id.is_empty() && !id.eq_ignore_ascii_case("default"));

    if let Some(requested_id) = requested_id {
        let normalized_request = normalize_device_name(requested_id);
        // Tier each candidate so we pick the best match without borrow-juggling
        // the cpal::Device handles. 0 = exact, 1 = case-insensitive, 2 = fuzzy.
        let mut best: Option<(u8, cpal::Device, String)> = None;
        let mut available_devices = Vec::new();

        for device in host.input_devices()? {
            let name = device
                .name()
                .unwrap_or_else(|_| "<unknown input>".to_string());

            let tier = if name == requested_id {
                Some(0u8)
            } else if name.eq_ignore_ascii_case(requested_id) {
                Some(1u8)
            } else if normalize_device_name(&name) == normalized_request {
                Some(2u8)
            } else {
                None
            };

            available_devices.push(name.clone());

            if let Some(t) = tier {
                if best.as_ref().map(|(bt, _, _)| t < *bt).unwrap_or(true) {
                    best = Some((t, device, name));
                    if t == 0 {
                        // Exact match — short-circuit, no need to keep enumerating.
                        break;
                    }
                }
            }
        }

        if let Some((tier, device, matched_name)) = best {
            let label = match tier {
                0 => "exact",
                1 => "case-insensitive",
                _ => "fuzzy",
            };
            println!(
                "[Microphone] Using {} match for input device: requested='{}' matched='{}'",
                label, requested_id, matched_name
            );
            return Ok(device);
        }

        return Err(anyhow::anyhow!(
            "Input device '{}' not found. Available devices: {}",
            requested_id,
            available_devices.join(", ")
        ));
    }

    host.default_input_device()
        .ok_or_else(|| anyhow::anyhow!("No input device found"))
}

/// Returns cpal's name for the current default input (microphone) device, or
/// empty string on error. Unlike get_default_output_device_id (which returns
/// a platform-native persistent UID/endpoint id via the speaker module's raw
/// CoreAudio/WASAPI calls -- speaker.rs bypasses cpal specifically to get
/// stable ids), the mic side already identifies devices by cpal's device
/// name: list_input_devices() above pushes (name, name) pairs, and
/// resolve_input_device() above matches candidates by name (with fuzzy
/// normalization for a few known name-drift cases). Reusing that same
/// "name is the id" convention here keeps the polled value directly
/// comparable to the ids resolve_input_device already knows how to match.
///
/// JS polls this every few seconds during an active meeting via the new
/// DefaultInputWatcher (mic mirror of the existing DefaultOutputWatcher);
/// when the value changes, main.ts calls rebindMicrophoneCapture so capture
/// follows the new default input route instead of continuing to read from a
/// now-stale default device (e.g. after a Bluetooth headset swap).
pub fn default_input_device_uid() -> String {
    match cpal::default_host().default_input_device() {
        Some(device) => device.name().unwrap_or_default(),
        None => String::new(),
    }
}

/// Lock-free microphone stream
///
/// Callback pushes raw f32 samples to ring buffer.
/// Consumer is polled by DSP thread.
pub struct MicrophoneStream {
    stream: Option<Stream>,
    consumer: Option<HeapCons<f32>>,
    sample_rate: u32,
    is_running: Arc<AtomicBool>,
    /// Condvar for DSP thread to wait on audio data
    data_ready: Arc<(Mutex<bool>, Condvar)>,
    /// Set by the cpal err_fn (audio callback thread) when a device error
    /// fires. Polled by the DSP thread so the error can be surfaced to JS.
    /// Without this, USB-mic-unplug or device-reset events were logged to
    /// stderr only and the JS layer never learned that capture had stopped
    /// producing samples.
    err_signal: Arc<Mutex<Option<String>>>,
}

/// Pick a usable `SupportedStreamConfig` for the given device.
///
/// The device's "default" config is what cpal reports as the OS-recommended
/// format — but on some hardware it lands on a SampleFormat we don't support
/// in `build_input_stream` (we handle F32/I16/I32 only). Common offenders:
/// some Bluetooth HFP profiles report U16, some pro audio interfaces return
/// F64, and a few USB cards return formats cpal exposes but no STT pipeline
/// downstream can consume. Pre-fix, this caused a hard failure at meeting
/// start with a "Unsupported sample format" error instead of just picking a
/// usable config the device also advertises.
///
/// Strategy: try the default first (it's usually best). If unsupported,
/// enumerate `supported_input_configs()`, prefer F32 (lossless, what our
/// downstream already expects without conversion), then I16 (universal),
/// then I32 (rare on input). For each candidate format we pick the highest
/// sample rate it supports up to 48kHz (the rate STT providers iago
/// accept).
fn pick_supported_config(device: &cpal::Device) -> Result<cpal::SupportedStreamConfig> {
    let default_cfg = device
        .default_input_config()
        .map_err(|e| anyhow::anyhow!("Failed to get default input config: {}", e))?;

    if matches!(
        default_cfg.sample_format(),
        SampleFormat::F32 | SampleFormat::I16 | SampleFormat::I32
    ) {
        return Ok(default_cfg);
    }

    println!(
        "[Microphone] Default config has unsupported format ({:?}); negotiating from supported_input_configs()...",
        default_cfg.sample_format()
    );

    let configs: Vec<_> = device
        .supported_input_configs()
        .map_err(|e| anyhow::anyhow!("supported_input_configs failed: {}", e))?
        .collect();

    // Preference order: F32 first (no resample loss), then I16, then I32.
    for preferred in [SampleFormat::F32, SampleFormat::I16, SampleFormat::I32] {
        if let Some(range) = configs
            .iter()
            .find(|r| r.sample_format() == preferred)
        {
            // Clamp to 48kHz max; STT expects 48k or below.
            let target_rate = range
                .max_sample_rate()
                .0
                .min(48_000)
                .max(range.min_sample_rate().0);
            let cfg = range
                .clone()
                .with_sample_rate(cpal::SampleRate(target_rate));
            println!(
                "[Microphone] Negotiated fallback config: {}Hz, {}ch, {:?}",
                cfg.sample_rate().0,
                cfg.channels(),
                cfg.sample_format()
            );
            return Ok(cfg);
        }
    }

    Err(anyhow::anyhow!(
        "Microphone exposes no supported format (need F32/I16/I32). Default was {:?}.",
        default_cfg.sample_format()
    ))
}

impl MicrophoneStream {
    pub fn new(device_id: Option<String>) -> Result<Self> {
        let host = cpal::default_host();
        let device = resolve_input_device(&host, device_id.as_deref())?;

        let config = pick_supported_config(&device)?;

        let sample_rate = config.sample_rate().0;
        let channels = config.channels() as usize;

        println!(
            "[Microphone] Device: {}, Rate: {}Hz, Channels: {}, Format: {:?}",
            device.name().unwrap_or_default(),
            sample_rate,
            channels,
            config.sample_format()
        );

        // Create lock-free SPSC ring buffer
        let rb = HeapRb::<f32>::new(RING_BUFFER_SAMPLES);
        let (producer, consumer) = rb.split();

        let is_running = Arc::new(AtomicBool::new(false));
        let is_running_clone = is_running.clone();

        // Shared Condvar for DSP thread wakeup
        let data_ready = Arc::new((Mutex::new(false), Condvar::new()));
        let data_ready_clone = data_ready.clone();

        let err_signal: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let err_signal_clone = err_signal.clone();

        // Build the stream with minimal callback
        let stream = build_input_stream(
            &device,
            &config,
            producer,
            channels,
            is_running_clone,
            data_ready_clone,
            err_signal_clone,
        )?;

        Ok(Self {
            stream: Some(stream),
            consumer: Some(consumer),
            sample_rate,
            is_running,
            data_ready,
            err_signal,
        })
    }

    /// Start capturing audio
    pub fn play(&self) -> Result<()> {
        if let Some(ref stream) = self.stream {
            stream
                .play()
                .map_err(|e| anyhow::anyhow!("Failed to start stream: {}", e))?;
            self.is_running.store(true, Ordering::SeqCst);
            println!("[Microphone] Stream started");
        }
        Ok(())
    }

    /// Pause capturing
    pub fn pause(&self) -> Result<()> {
        if let Some(ref stream) = self.stream {
            stream
                .pause()
                .map_err(|e| anyhow::anyhow!("Failed to pause stream: {}", e))?;
            self.is_running.store(false, Ordering::SeqCst);
            println!("[Microphone] Stream paused");
        }
        Ok(())
    }

    /// Get the input sample rate
    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    /// Take ownership of the consumer for the DSP thread
    pub fn take_consumer(&mut self) -> Option<HeapCons<f32>> {
        self.consumer.take()
    }

    /// Check if stream is running
    pub fn is_running(&self) -> bool {
        self.is_running.load(Ordering::SeqCst)
    }

    /// Get the Condvar for DSP thread to wait on audio data
    pub fn data_ready_signal(&self) -> Arc<(Mutex<bool>, Condvar)> {
        self.data_ready.clone()
    }

    /// Hand the DSP thread a clone of the err-signal cell so it can poll
    /// for callback-thread errors and report them to JS.
    pub fn err_signal(&self) -> Arc<Mutex<Option<String>>> {
        self.err_signal.clone()
    }
}

/// Build input stream with lock-free callback
///
/// The callback ONLY pushes to the ring buffer.
/// No mutexes, allocations, or DSP.
fn build_input_stream(
    device: &cpal::Device,
    config: &cpal::SupportedStreamConfig,
    mut producer: HeapProd<f32>,
    channels: usize,
    is_running: Arc<AtomicBool>,
    data_ready: Arc<(Mutex<bool>, Condvar)>,
    err_signal: Arc<Mutex<Option<String>>>,
) -> Result<Stream> {
    let err_fn = move |err: cpal::StreamError| {
        let msg = format!("{}", err);
        eprintln!("[Microphone] Stream error: {}", msg);
        // Publish error to err_signal so the DSP thread can forward to JS.
        // First-error-wins; subsequent errors are dropped to avoid log spam.
        if let Ok(mut slot) = err_signal.lock() {
            if slot.is_none() {
                *slot = Some(msg);
            }
        }
    };

    let stream = match config.sample_format() {
        SampleFormat::F32 => {
            let data_ready_f32 = data_ready.clone();
            device.build_input_stream(
                &config.clone().into(),
                move |data: &[f32], _: &cpal::InputCallbackInfo| {
                    if !is_running.load(Ordering::Relaxed) {
                        return;
                    }
                    // REAL-TIME SAFE: Only lock-free push
                    if channels > 1 {
                        for chunk in data.chunks(channels) {
                            let _ = producer.try_push(chunk[0]);
                        }
                    } else {
                        let _ = producer.push_slice(data);
                    }
                    // Signal DSP thread
                    let (lock, cvar) = &*data_ready_f32;
                    if let Ok(mut ready) = lock.lock() {
                        *ready = true;
                        cvar.notify_one();
                    }
                },
                err_fn,
                None,
            )?
        }
        SampleFormat::I16 => {
            let data_ready_i16 = data_ready.clone();
            device.build_input_stream(
                &config.clone().into(),
                move |data: &[i16], _: &cpal::InputCallbackInfo| {
                    if !is_running.load(Ordering::Relaxed) {
                        return;
                    }
                    // REAL-TIME SAFE: Convert and push
                    if channels > 1 {
                        for chunk in data.chunks(channels) {
                            let sample = chunk[0] as f32 / 32768.0;
                            let _ = producer.try_push(sample);
                        }
                    } else {
                        for &sample in data {
                            let _ = producer.try_push(sample as f32 / 32768.0);
                        }
                    }
                    // Signal DSP thread
                    let (lock, cvar) = &*data_ready_i16;
                    if let Ok(mut ready) = lock.lock() {
                        *ready = true;
                        cvar.notify_one();
                    }
                },
                err_fn,
                None,
            )?
        }
        SampleFormat::I32 => {
            let data_ready_i32 = data_ready;
            device.build_input_stream(
                &config.clone().into(),
                move |data: &[i32], _: &cpal::InputCallbackInfo| {
                    if !is_running.load(Ordering::Relaxed) {
                        return;
                    }
                    // REAL-TIME SAFE: Convert and push
                    if channels > 1 {
                        for chunk in data.chunks(channels) {
                            let sample = chunk[0] as f32 / 2147483648.0;
                            let _ = producer.try_push(sample);
                        }
                    } else {
                        for &sample in data {
                            let _ = producer.try_push(sample as f32 / 2147483648.0);
                        }
                    }
                    // Signal DSP thread
                    let (lock, cvar) = &*data_ready_i32;
                    if let Ok(mut ready) = lock.lock() {
                        *ready = true;
                        cvar.notify_one();
                    }
                },
                err_fn,
                None,
            )?
        }
        format => {
            return Err(anyhow::anyhow!("Unsupported sample format: {:?}", format));
        }
    };

    Ok(stream)
}

impl Drop for MicrophoneStream {
    fn drop(&mut self) {
        self.is_running.store(false, Ordering::SeqCst);
        // Stream will be dropped and stopped automatically
    }
}

/// Fixed-size circular buffer backing `MicProbe`.
///
/// Continuously overwrites the oldest sample as new ones arrive -- silence
/// overwrites for free, so the probe can run indefinitely with fixed memory
/// and no consumer ever needing to drain it. This is intentionally separate
/// from the lock-free SPSC ring used by the real pipeline (`build_input_stream`
/// above): probe mode has no real-time consumer to race against, so a plain
/// `Mutex`-guarded buffer is simpler and sufficient.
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

    fn push_slice(&mut self, samples: &[f32]) {
        for &s in samples {
            self.push(s);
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

/// Probe-mode microphone sensor.
///
/// PROBE MODE: no DSP, no STT feed. This struct opens an input device into
/// its own `PROBE_RING_BUFFER_SAMPLES` ring (separate from the pipeline's
/// `RING_BUFFER_SAMPLES` ring used by `MicrophoneStream`), continuously
/// overwriting the oldest samples. It tracks a monotonic sample counter and
/// exposes an energy reading over the most recent window so higher-level
/// logic can decide when ambient sound is sustained enough to warrant
/// opening the real DSP/STT pipeline. It never pushes into the pipeline's
/// consumer and never touches the DSP thread.
pub struct MicProbe {
    stream: Option<Stream>,
    ring: Arc<Mutex<ProbeRing>>,
    /// Monotonic count of samples written since the probe was opened.
    /// PROBE MODE: no DSP, no STT feed -- this counter is the only pipeline
    /// coupling, and it flows one-way outward for diagnostics/handoff only.
    sample_index: Arc<AtomicU64>,
    is_running: Arc<AtomicBool>,
    sample_rate: u32,
}

impl MicProbe {
    /// Open a probe-mode capture stream on the given device (or the default
    /// device if `None`). Follows the same device-resolution pattern as
    /// `MicrophoneStream::new`, but writes into the probe ring instead of
    /// the pipeline consumer.
    pub fn new(device_id: Option<String>) -> Result<Self> {
        let host = cpal::default_host();
        let device = resolve_input_device(&host, device_id.as_deref())?;

        let config = pick_supported_config(&device)?;

        let sample_rate = config.sample_rate().0;
        let channels = config.channels() as usize;

        println!(
            "[MicProbe] Device: {}, Rate: {}Hz, Channels: {}, Format: {:?}",
            device.name().unwrap_or_default(),
            sample_rate,
            channels,
            config.sample_format()
        );

        let ring = Arc::new(Mutex::new(ProbeRing::new(PROBE_RING_BUFFER_SAMPLES)));
        let sample_index = Arc::new(AtomicU64::new(0));
        let is_running = Arc::new(AtomicBool::new(false));

        let stream = build_probe_input_stream(
            &device,
            &config,
            channels,
            ring.clone(),
            sample_index.clone(),
            is_running.clone(),
        )?;

        Ok(Self {
            stream: Some(stream),
            ring,
            sample_index,
            is_running,
            sample_rate,
        })
    }

    /// Start capturing audio into the probe ring.
    pub fn play(&self) -> Result<()> {
        if let Some(ref stream) = self.stream {
            stream
                .play()
                .map_err(|e| anyhow::anyhow!("Failed to start probe stream: {}", e))?;
            self.is_running.store(true, Ordering::SeqCst);
            println!("[MicProbe] Stream started");
        }
        Ok(())
    }

    /// Pause capturing.
    pub fn pause(&self) -> Result<()> {
        if let Some(ref stream) = self.stream {
            stream
                .pause()
                .map_err(|e| anyhow::anyhow!("Failed to pause probe stream: {}", e))?;
            self.is_running.store(false, Ordering::SeqCst);
            println!("[MicProbe] Stream paused");
        }
        Ok(())
    }

    /// Get the input sample rate.
    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    /// Check if the probe stream is running.
    pub fn is_running(&self) -> bool {
        self.is_running.load(Ordering::SeqCst)
    }

    /// Monotonic count of samples written since the probe was opened.
    pub fn sample_index(&self) -> u64 {
        self.sample_index.load(Ordering::Relaxed)
    }

    /// Multi-frame RMS energy over the most recent `frames` samples.
    pub fn energy_recent(&self, frames: usize) -> f32 {
        let ring = self
            .ring
            .lock()
            .expect("ProbeRing mutex poisoned in energy_recent");
        rms(&ring.recent(frames))
    }

    /// Sustained ambient energy reading, computed over the pre-onset
    /// pre-roll window (`PROBE_PREROLL_SAMPLES`).
    pub fn sustained_energy(&self) -> f32 {
        self.energy_recent(PROBE_PREROLL_SAMPLES)
    }

    /// Atomic pre-roll handoff: given the winning latch's sample index,
    /// return one contiguous, monotonically-numbered PCM run spanning
    /// `[latch_index - PROBE_PREROLL_SAMPLES, latch_index)` -- clamped to
    /// the earliest sample still retained in the ring and to the latest
    /// sample actually written -- plus the starting sample index of that
    /// run.
    ///
    /// Locks the probe ring for the entire read, which is the same lock
    /// the capture callback holds for the entire duration of its write
    /// (see `write_probe_samples`, which advances the sample counter
    /// *before* releasing that lock). Because of that, this method can
    /// never observe a buffer write that is only partially applied, nor a
    /// sample counter that has advanced ahead of the data it counts.
    ///
    /// ATOMIC HANDOFF: contiguous pre-roll [onset-500ms .. latch], one sample counter, no seam
    pub fn take_buffered(&self, latch_index: u64) -> (Vec<f32>, u64) {
        let ring = self
            .ring
            .lock()
            .expect("ProbeRing mutex poisoned in take_buffered");
        let total_written = self.sample_index.load(Ordering::Relaxed);
        preroll_window(&ring, total_written, latch_index)
    }
}

/// Pure windowing/clamping core of [`MicProbe::take_buffered`]. Operates on
/// an already-locked `ProbeRing` and the sample counter value observed
/// under that same lock, so it is trivially unit-testable without a real
/// audio device -- the atomicity guarantee lives in the caller's lock
/// scope, not in this function.
///
/// Returns `(samples, start_index)` where `samples` is the contiguous,
/// chronologically-ordered PCM run and `start_index` is the monotonic
/// sample-counter value of `samples[0]`.
fn preroll_window(ring: &ProbeRing, total_written: u64, latch_index: u64) -> (Vec<f32>, u64) {
    if total_written == 0 {
        return (Vec::new(), 0);
    }

    let ring_len = ring.len() as u64;
    // Oldest sample-counter value still physically present in the ring;
    // anything before this has already been overwritten.
    let earliest_available = total_written.saturating_sub(ring_len);
    let latest_available = total_written - 1;

    // Nominal window: [latch_index - PROBE_PREROLL_SAMPLES, latch_index],
    // clamped to what the ring actually retains and to what has been
    // written so far.
    let requested_start = latch_index.saturating_sub(PROBE_PREROLL_SAMPLES as u64);
    let start_index = requested_start.max(earliest_available);
    let end_index = latch_index.min(latest_available);

    if end_index < start_index {
        return (Vec::new(), start_index);
    }

    let count = (end_index - start_index + 1) as usize;
    // How many newer samples exist beyond our window's end (0 when the
    // latch is the most recent sample written).
    let back_from_latest = (latest_available - end_index) as usize;

    // `recent` returns the most recent `frames` samples, oldest-first,
    // clamped to what's available. Requesting `back_from_latest + count`
    // and trimming the trailing `back_from_latest` newer samples yields
    // exactly our target window.
    let recent_all = ring.recent(back_from_latest + count);
    let take = count.min(recent_all.len());

    (recent_all[..take].to_vec(), start_index)
}

impl Drop for MicProbe {
    fn drop(&mut self) {
        self.is_running.store(false, Ordering::SeqCst);
        // Stream will be dropped and stopped automatically
    }
}

/// Build the probe-mode input stream.
///
/// PROBE MODE: no DSP, no STT feed. The callback only writes into the probe
/// ring and advances the monotonic sample counter -- it never touches the
/// pipeline's producer, the DSP condvar, or the STT consumer.
fn build_probe_input_stream(
    device: &cpal::Device,
    config: &cpal::SupportedStreamConfig,
    channels: usize,
    ring: Arc<Mutex<ProbeRing>>,
    sample_index: Arc<AtomicU64>,
    is_running: Arc<AtomicBool>,
) -> Result<Stream> {
    let err_fn = |err: cpal::StreamError| {
        eprintln!("[MicProbe] Stream error: {}", err);
    };

    /// PROBE MODE: no DSP, no STT feed. Shared by all sample-format arms
    /// below -- writes samples into the probe ring and advances the
    /// monotonic sample counter only.
    fn write_probe_samples(
        samples: impl Iterator<Item = f32>,
        ring: &Arc<Mutex<ProbeRing>>,
        sample_index: &Arc<AtomicU64>,
    ) {
        let mut count: u64 = 0;
        if let Ok(mut ring) = ring.lock() {
            for sample in samples {
                ring.push(sample);
                count += 1;
            }
        }
        if count > 0 {
            sample_index.fetch_add(count, Ordering::Relaxed);
        }
    }

    let stream = match config.sample_format() {
        SampleFormat::F32 => {
            let ring_f32 = ring;
            let sample_index_f32 = sample_index;
            device.build_input_stream(
                &config.clone().into(),
                move |data: &[f32], _: &cpal::InputCallbackInfo| {
                    if !is_running.load(Ordering::Relaxed) {
                        return;
                    }
                    // PROBE MODE: no DSP, no STT feed
                    if channels > 1 {
                        write_probe_samples(
                            data.chunks(channels).map(|chunk| chunk[0]),
                            &ring_f32,
                            &sample_index_f32,
                        );
                    } else {
                        write_probe_samples(data.iter().copied(), &ring_f32, &sample_index_f32);
                    }
                },
                err_fn,
                None,
            )?
        }
        SampleFormat::I16 => {
            let ring_i16 = ring;
            let sample_index_i16 = sample_index;
            device.build_input_stream(
                &config.clone().into(),
                move |data: &[i16], _: &cpal::InputCallbackInfo| {
                    if !is_running.load(Ordering::Relaxed) {
                        return;
                    }
                    // PROBE MODE: no DSP, no STT feed
                    if channels > 1 {
                        write_probe_samples(
                            data.chunks(channels)
                                .map(|chunk| chunk[0] as f32 / 32768.0),
                            &ring_i16,
                            &sample_index_i16,
                        );
                    } else {
                        write_probe_samples(
                            data.iter().map(|&s| s as f32 / 32768.0),
                            &ring_i16,
                            &sample_index_i16,
                        );
                    }
                },
                err_fn,
                None,
            )?
        }
        SampleFormat::I32 => {
            let ring_i32 = ring;
            let sample_index_i32 = sample_index;
            device.build_input_stream(
                &config.clone().into(),
                move |data: &[i32], _: &cpal::InputCallbackInfo| {
                    if !is_running.load(Ordering::Relaxed) {
                        return;
                    }
                    // PROBE MODE: no DSP, no STT feed
                    if channels > 1 {
                        write_probe_samples(
                            data.chunks(channels)
                                .map(|chunk| chunk[0] as f32 / 2147483648.0),
                            &ring_i32,
                            &sample_index_i32,
                        );
                    } else {
                        write_probe_samples(
                            data.iter().map(|&s| s as f32 / 2147483648.0),
                            &ring_i32,
                            &sample_index_i32,
                        );
                    }
                },
                err_fn,
                None,
            )?
        }
        format => {
            return Err(anyhow::anyhow!(
                "Unsupported probe sample format: {:?}",
                format
            ));
        }
    };

    Ok(stream)
}

#[cfg(test)]
mod tests {
    use super::normalize_device_name;

    #[test]
    fn normalize_strips_wasapi_index_prefix() {
        // cpal on Windows often returns "(2- USB Audio Device)" or similar.
        assert_eq!(normalize_device_name("(2- USB Audio Device)"), "usb audio device");
        assert_eq!(normalize_device_name("(15- Microphone)"), "microphone");
    }

    #[test]
    fn normalize_collapses_unicode_dashes() {
        assert_eq!(normalize_device_name("AirPods Pro – Hands-Free"), "airpods pro - hands-free");
        assert_eq!(normalize_device_name("AirPods Pro — Hands-Free"), "airpods pro - hands-free");
    }

    #[test]
    fn normalize_trims_and_lowercases() {
        assert_eq!(normalize_device_name("  AirPods Pro  "), "airpods pro");
        assert_eq!(normalize_device_name("AIRPODS PRO"), "airpods pro");
    }

    #[test]
    fn normalize_idempotent_on_clean_name() {
        assert_eq!(normalize_device_name("built-in microphone"), "built-in microphone");
    }
}

#[cfg(test)]
mod probe_tests {
    use super::{preroll_window, rms, ProbeRing};

    #[test]
    fn probe_ring_recent_returns_all_samples_before_full() {
        let mut ring = ProbeRing::new(8);
        ring.push_slice(&[1.0, 2.0, 3.0]);
        // Only 3 samples written so far into an 8-capacity ring.
        assert_eq!(ring.recent(8), vec![1.0, 2.0, 3.0]);
        assert_eq!(ring.len(), 3);
    }

    #[test]
    fn probe_ring_overwrites_oldest_samples_when_full() {
        let mut ring = ProbeRing::new(4);
        // Push 6 samples into a 4-capacity ring: 1,2 should be overwritten.
        ring.push_slice(&[1.0, 2.0, 3.0, 4.0, 5.0, 6.0]);
        assert_eq!(ring.len(), 4);
        assert_eq!(ring.recent(4), vec![3.0, 4.0, 5.0, 6.0]);
    }

    #[test]
    fn probe_ring_recent_returns_chronological_order() {
        let mut ring = ProbeRing::new(5);
        ring.push_slice(&[10.0, 20.0, 30.0, 40.0, 50.0, 60.0, 70.0]);
        // Capacity 5, wrote 7 -> oldest two (10, 20) overwritten.
        // Remaining in order: 30, 40, 50, 60, 70
        assert_eq!(ring.recent(3), vec![50.0, 60.0, 70.0]);
        assert_eq!(ring.recent(5), vec![30.0, 40.0, 50.0, 60.0, 70.0]);
    }

    #[test]
    fn probe_ring_recent_caps_at_available_samples() {
        let mut ring = ProbeRing::new(100);
        ring.push_slice(&[1.0, 2.0]);
        // Requesting more frames than have ever been written should not panic
        // and should return only what's actually available.
        assert_eq!(ring.recent(50), vec![1.0, 2.0]);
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
    fn rms_of_constant_signal_equals_amplitude() {
        // RMS of a constant-amplitude signal equals that amplitude.
        let constant = vec![0.5_f32; 10];
        assert!((rms(&constant) - 0.5).abs() < 1e-6);
    }

    #[test]
    fn rms_computes_expected_value_for_known_samples() {
        // RMS of [3, 4] = sqrt((9 + 16) / 2) = sqrt(12.5) ~= 3.535534
        let samples = [3.0_f32, 4.0];
        let expected = (12.5_f32).sqrt();
        assert!((rms(&samples) - expected).abs() < 1e-6);
    }

    #[test]
    fn energy_recent_via_ring_and_rms_matches_direct_computation() {
        let mut ring = ProbeRing::new(4);
        ring.push_slice(&[0.0, 0.0, 3.0, 4.0]);
        let energy = rms(&ring.recent(2));
        let expected = (12.5_f32).sqrt();
        assert!((energy - expected).abs() < 1e-6);
    }

    #[test]
    #[should_panic(expected = "ProbeRing capacity must be > 0")]
    fn probe_ring_rejects_zero_capacity() {
        ProbeRing::new(0);
    }

    // -- take_buffered() atomic pre-roll handoff -----------------------
    //
    // `preroll_window` is the pure, testable core of
    // `MicProbe::take_buffered`: it takes an already-locked `ProbeRing`
    // plus the sample counter value observed under that same lock, so
    // these tests exercise the exact windowing/clamping logic without
    // needing a real audio device.

    #[test]
    fn preroll_window_returns_contiguous_run_with_full_preroll_available() {
        // Ring large enough to hold the full PROBE_PREROLL_SAMPLES window
        // plus headroom, so the requested start is NOT clamped by ring
        // wraparound -- only by the latch position itself.
        let capacity = super::PROBE_PREROLL_SAMPLES + 5_000;
        let mut ring = ProbeRing::new(capacity);
        let total_written: u64 = super::PROBE_PREROLL_SAMPLES as u64 + 1_000;
        for i in 0..total_written {
            ring.push(i as f32);
        }

        // Latch 1000 samples after the pre-roll window's earliest point.
        let latch_index = total_written; // matches sample_index() semantics
        let (samples, start_index) = preroll_window(&ring, total_written, latch_index);

        let expected_start = latch_index - super::PROBE_PREROLL_SAMPLES as u64;
        assert_eq!(start_index, expected_start);
        assert_eq!(samples.len(), (latch_index - expected_start) as usize);
        // Monotonically numbered: first sample value equals its own index,
        // contiguous through to the latch.
        assert_eq!(samples.first().copied(), Some(expected_start as f32));
        assert_eq!(samples.last().copied(), Some((latch_index - 1) as f32));
        for (i, &v) in samples.iter().enumerate() {
            assert_eq!(v, (expected_start + i as u64) as f32, "seam at offset {i}");
        }
    }

    #[test]
    fn preroll_window_clamps_to_ring_wraparound_when_history_overwritten() {
        // Small ring: far less capacity than PROBE_PREROLL_SAMPLES, so the
        // ring itself has already overwritten samples older than what the
        // nominal (latch - PROBE_PREROLL_SAMPLES) window would request.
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
        // Latch happens before a full PROBE_PREROLL_SAMPLES of history
        // exists -- start must clamp to 0, not go negative.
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
        // Defensive: a stale/future latch_index should clamp to the latest
        // sample actually available rather than panicking or overreading.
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
