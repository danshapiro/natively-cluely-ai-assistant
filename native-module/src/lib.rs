#![deny(clippy::all)]

#[macro_use]
extern crate napi_derive;

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use ringbuf::traits::Consumer;

pub mod audio_config;
pub mod license;
pub mod microphone;
pub mod resampler;
pub mod silence_suppression;
pub mod speaker;

#[cfg(target_os = "macos")]
pub mod stealth_window;

#[cfg(target_os = "macos")]
pub mod keyboard_tap;

use crate::audio_config::{CHUNK_BATCH_COUNT, CHUNK_BATCH_TIMEOUT_MS, DSP_POLL_MS};
use crate::resampler::Resampler;
use crate::silence_suppression::{FrameAction, SilenceSuppressionConfig, SilenceSuppressor};
use std::time::Instant;

/// Canonical pipeline sample rate. All STT providers receive audio at this rate,
/// produced once (with proper anti-aliasing) by the rubato resampler in the DSP
/// loop — instead of each provider re-deriving it via crude decimation. Google
/// STT best practices recommend capturing at >=16kHz; speech energy is sub-8kHz
/// so 16kHz (8kHz Nyquist) is the correct universal floor for streaming STT.
const CANONICAL_STT_RATE: u32 = 16000;

// ============================================================================
// HELPERS — i16 slice → zero-copy LE bytes
// ============================================================================

/// Convert an i16 slice to little-endian bytes.
///
/// All targets supported by Iago (macOS x64/arm64, Windows x64, Linux x64)
/// are little-endian, so `i16` in memory IS the little-endian byte
/// representation. `bytemuck::cast_slice` produces a `&[u8]` view of the same
/// memory in O(1) with no per-sample work; we then `to_vec` once into the
/// owned buffer napi requires for `Buffer::from(Vec<u8>)`.
///
/// Replaces the previous per-sample `extend_from_slice(&s.to_le_bytes())` loop,
/// which did 960 sequential 2-byte appends per 20ms chunk × 50 chunks/sec.
#[inline]
fn i16_slice_to_le_bytes(samples: &[i16]) -> Vec<u8> {
    bytemuck::cast_slice::<i16, u8>(samples).to_vec()
}

/// Convert an f32 slice (raw probe-mode PCM -- see `AudioProbe::take_buffered`
/// below) to little-endian bytes for a napi `Buffer` hand-off. Same
/// zero-copy-reinterpret rationale as `i16_slice_to_le_bytes` above.
#[inline]
fn f32_slice_to_le_bytes(samples: &[f32]) -> Vec<u8> {
    bytemuck::cast_slice::<f32, u8>(samples).to_vec()
}

/// Coalesces up to `CHUNK_BATCH_COUNT` Send/SendSilence DSP frames into a
/// single tsfn (V8 boundary) call. Each tsfn invocation traverses the napi
/// scheduler, allocates a JS Buffer wrapper, and dispatches an event-loop
/// task — non-trivial overhead per ~1.9 KB chunk. Coalescing 3 frames cuts
/// boundary crossings 3× while keeping latency below STT framing thresholds
/// (Google / Soniox / Deepgram all accept 60–100 ms framing).
///
/// Flush triggers:
///   - `frames` == CHUNK_BATCH_COUNT (capacity reached), or
///   - `(now - first_push_at) > CHUNK_BATCH_TIMEOUT_MS` (timeout for trailing
///     speech in light traffic), or
///   - explicit `flush()` (DSP loop exit).
struct BatchEmitter {
    buffer: Vec<u8>,
    frames: usize,
    first_push_at: Option<Instant>,
}
impl BatchEmitter {
    fn new(estimated_chunk_bytes: usize) -> Self {
        Self {
            buffer: Vec::with_capacity(estimated_chunk_bytes * CHUNK_BATCH_COUNT),
            frames: 0,
            first_push_at: None,
        }
    }
    fn push(&mut self, bytes: &[u8], tsfn: &ThreadsafeFunction<Buffer>) {
        if self.first_push_at.is_none() {
            self.first_push_at = Some(Instant::now());
        }
        self.buffer.extend_from_slice(bytes);
        self.frames += 1;
        if self.frames >= CHUNK_BATCH_COUNT {
            self.flush(tsfn);
        }
    }
    fn maybe_flush_timeout(&mut self, tsfn: &ThreadsafeFunction<Buffer>) {
        if let Some(t) = self.first_push_at {
            if t.elapsed().as_millis() >= CHUNK_BATCH_TIMEOUT_MS {
                self.flush(tsfn);
            }
        }
    }
    fn flush(&mut self, tsfn: &ThreadsafeFunction<Buffer>) {
        if self.buffer.is_empty() {
            self.first_push_at = None;
            self.frames = 0;
            return;
        }
        // Move buffer's contents out into a fresh Vec for the napi Buffer.
        // Keep the original allocation for the next batch.
        let take = std::mem::take(&mut self.buffer);
        self.buffer.reserve(take.capacity());
        tsfn.call(
            Ok(Buffer::from(take)),
            ThreadsafeFunctionCallMode::NonBlocking,
        );
        self.frames = 0;
        self.first_push_at = None;
    }
}

// ============================================================================
// SYSTEM AUDIO CAPTURE (CoreAudio Tap / ScreenCaptureKit on macOS)
// ============================================================================

#[napi]
pub struct SystemAudioCapture {
    stop_signal: Arc<AtomicBool>,
    capture_thread: Option<thread::JoinHandle<()>>,
    /// Shared atomic EMITTED sample rate — the rate of the PCM actually handed to
    /// JS/STT. Equals CANONICAL_STT_RATE (16000) when the resampler is active,
    /// or the native rate if resampler init failed (passthrough). Updated by the
    /// background thread once the device + resampler are initialized.
    sample_rate: Arc<AtomicU32>,
    /// Shared atomic NATIVE hardware rate (e.g. 48000). Kept for diagnostics and
    /// HFP/Bluetooth-degradation detection — distinct from the emitted rate above.
    native_sample_rate: Arc<AtomicU32>,
    device_id: Option<String>,
    /// TRUTH: the device id the platform backend ACTUALLY opened for capture,
    /// populated by the background init thread once speaker::SpeakerInput
    /// resolves. Empty until then. See speaker::windows::CaptureInit for the
    /// root-cause rationale (a stale persisted endpoint GUID silently opening
    /// the wrong physical device with no way for JS to detect it).
    resolved_device_id: Arc<Mutex<String>>,
    /// TRUTH: true if the requested device_id could not be found and capture
    /// silently fell back to the platform default device instead.
    used_fallback: Arc<AtomicBool>,
}

#[napi]
impl SystemAudioCapture {
    #[napi(constructor)]
    pub fn new(device_id: Option<String>) -> napi::Result<Self> {
        println!("[SystemAudioCapture] Created (device: {:?})", device_id);

        Ok(SystemAudioCapture {
            stop_signal: Arc::new(AtomicBool::new(false)),
            capture_thread: None,
            // Emitted rate is the canonical STT rate by default (resampler active).
            sample_rate: Arc::new(AtomicU32::new(CANONICAL_STT_RATE)),
            // Native default 48kHz (standard macOS CoreAudio rate) until the
            // background thread reports the real hardware rate.
            native_sample_rate: Arc::new(AtomicU32::new(48000)),
            device_id,
            resolved_device_id: Arc::new(Mutex::new(String::new())),
            used_fallback: Arc::new(AtomicBool::new(false)),
        })
    }

    /// TRUTH: the device id ACTUALLY opened for capture, as reported by the
    /// platform backend after resolution completes (~1-8s after start()).
    /// Empty string before that. main.ts polls this (mirroring the
    /// sample-rate poll pattern) so the device-selection-applied broadcast
    /// reflects ground truth instead of the id that was merely requested.
    #[napi]
    pub fn get_resolved_device_id(&self) -> String {
        self.resolved_device_id
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    /// TRUTH: true if the requested device could not be found and capture
    /// silently fell back to the platform default device.
    #[napi]
    pub fn get_used_fallback(&self) -> bool {
        self.used_fallback.load(Ordering::Acquire)
    }

    /// EMITTED sample rate — the rate of the PCM handed to STT (16000 when the
    /// resampler is active). This is what callers must declare to STT providers.
    #[napi]
    pub fn get_sample_rate(&self) -> u32 {
        self.sample_rate.load(Ordering::Acquire)
    }

    /// NATIVE hardware sample rate (e.g. 48000) — for diagnostics and
    /// HFP/Bluetooth-degradation detection only. NOT the rate of emitted bytes.
    #[napi]
    pub fn get_native_sample_rate(&self) -> u32 {
        self.native_sample_rate.load(Ordering::Acquire)
    }

    #[napi]
    pub fn start(
        &mut self,
        callback: ThreadsafeFunction<Buffer>,
        on_speech_ended: Option<ThreadsafeFunction<bool>>,
    ) -> napi::Result<()> {
        // Guard against double-start — prevents spawning concurrent threads
        if self.capture_thread.is_some() {
            return Err(napi::Error::from_reason("Capture already running"));
        }

        let tsfn = callback;
        let speech_ended_tsfn = on_speech_ended;

        self.stop_signal.store(false, Ordering::SeqCst);
        let stop_signal = self.stop_signal.clone();
        let sample_rate_shared = self.sample_rate.clone();
        let native_rate_shared = self.native_sample_rate.clone();
        let device_id = self.device_id.clone();
        let resolved_device_id_shared = self.resolved_device_id.clone();
        let used_fallback_shared = self.used_fallback.clone();

        // ALL init + DSP runs in background thread — start() returns INSTANTLY
        self.capture_thread = Some(thread::spawn(move || {
            // 1. SpeakerInput Init (takes 5-7 seconds — runs OFF main thread)
            println!("[SystemAudioCapture] Background init starting...");
            // TRUTH: if the FIRST attempt (with the requested device_id) fails
            // outright and we retry with None, that is unambiguously a
            // fallback regardless of what the retry itself resolves to — the
            // original request was not honored. Recorded here because this
            // Err path is a different failure mode than the per-platform
            // silent device-not-found fallback tracked inside stream() below.
            let mut outer_forced_fallback = false;
            let input = match speaker::SpeakerInput::new(device_id.clone()) {
                Ok(i) => i,
                Err(e) => {
                    println!("[SystemAudioCapture] Init failed: {}. Trying default...", e);
                    outer_forced_fallback = device_id.is_some();
                    match speaker::SpeakerInput::new(None) {
                        Ok(i) => i,
                        Err(e2) => {
                            let msg = format!(
                                "[SystemAudioCapture] FATAL: All init attempts failed: {}",
                                e2
                            );
                            eprintln!("{}", msg);
                            // Notify JS so it can emit 'error' and reset isRecording
                            tsfn.call(
                                Err(napi::Error::from_reason(msg)),
                                ThreadsafeFunctionCallMode::NonBlocking,
                            );
                            return;
                        }
                    }
                }
            };

            let mut stream = match input.stream() {
                Ok(s) => s,
                Err(e) => {
                    let msg = format!(
                        "[SystemAudioCapture] FATAL: stream() failed: {}",
                        e
                    );
                    eprintln!("{}", msg);
                    tsfn.call(
                        Err(napi::Error::from_reason(msg)),
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                    return;
                }
            };
            let mut consumer = match stream.take_consumer() {
                Some(c) => c,
                None => {
                    let msg = "[SystemAudioCapture] FATAL: Failed to get consumer".to_string();
                    eprintln!("{}", msg);
                    tsfn.call(
                        Err(napi::Error::from_reason(msg)),
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                    return;
                }
            };

            let native_rate = stream.sample_rate();
            // Publish the real native hardware rate for diagnostics / HFP detection.
            native_rate_shared.store(native_rate, Ordering::Release);

            // TRUTH: publish the device ACTUALLY opened, and whether a
            // fallback occurred, so JS can broadcast ground truth instead of
            // assuming the requested device_id was honored. See CaptureInit
            // (windows.rs) and the resolved_device_id/used_fallback fields on
            // SystemAudioCapture above for the full rationale.
            let resolved_id = stream.resolved_device_id().to_string();
            let fell_back = stream.used_fallback() || outer_forced_fallback;
            if let Ok(mut guard) = resolved_device_id_shared.lock() {
                *guard = resolved_id.clone();
            }
            used_fallback_shared.store(fell_back, Ordering::Release);
            println!(
                "[SystemAudioCapture] Resolved device: '{}' (fallback: {})",
                resolved_id, fell_back
            );

            // Build the high-quality anti-aliased resampler (native -> 16kHz).
            // If native is already 16kHz, or construction fails, fall back to
            // passthrough at the native rate so the DECLARED rate always matches
            // the bytes (a mismatch is what produced garbled "chipmunk" STT).
            let mut resampler: Option<Resampler> = if native_rate == CANONICAL_STT_RATE {
                None
            } else {
                match Resampler::new(native_rate as f64) {
                    Ok(r) => Some(r),
                    Err(e) => {
                        eprintln!("[SystemAudioCapture] Resampler init failed ({}); passthrough at {}Hz", e, native_rate);
                        None
                    }
                }
            };
            // The emitted rate is 16kHz when resampling, else the native rate.
            let emitted_rate = if resampler.is_some() { CANONICAL_STT_RATE } else { native_rate };
            sample_rate_shared.store(emitted_rate, Ordering::Release);
            println!(
                "[SystemAudioCapture] Background init complete. Native: {}Hz, Emitted: {}Hz. DSP starting.",
                native_rate, emitted_rate
            );

            // 2. DSP loop with silence suppression + WebRTC VAD.
            // Suppressor operates on the EMITTED-rate stream, so its internal VAD
            // decimation is a no-op when emitted_rate == 16000.
            let mut suppressor = SilenceSuppressor::new(SilenceSuppressionConfig {
                native_sample_rate: emitted_rate,
                ..SilenceSuppressionConfig::for_system_audio()
            });

            // 20ms chunks at the EMITTED rate (320 samples at 16kHz).
            let chunk_size = (emitted_rate as usize / 1000) * 20;
            let mut frame_buffer: Vec<i16> = Vec::with_capacity(chunk_size * 4);
            let mut raw_batch: Vec<f32> = Vec::with_capacity(4096);
            // PERF: pre-allocated frame scratch (avoids per-chunk Vec alloc).
            let mut frame_scratch: Vec<i16> = Vec::with_capacity(chunk_size);
            // PERF: coalesce up to CHUNK_BATCH_COUNT frames into one tsfn call.
            // Cuts V8 boundary crossings 3× with no perceptible STT-side latency.
            let mut emitter = BatchEmitter::new(chunk_size * 2);

            loop {
                if stop_signal.load(Ordering::Relaxed) {
                    break;
                }

                // Drain ALL available samples from ring buffer (lock-free)
                while let Some(sample) = consumer.try_pop() {
                    raw_batch.push(sample);
                }

                // Resample (anti-aliased) to 16kHz then convert to i16, OR convert
                // f32 -> i16 directly when passthrough. The resampler already
                // returns 16kHz i16; passthrough scales f32 -> i16 at native rate.
                if !raw_batch.is_empty() {
                    match resampler.as_mut() {
                        Some(r) => match r.resample_to_i16(&raw_batch) {
                            Ok(out) => frame_buffer.extend_from_slice(&out),
                            Err(e) => eprintln!("[SystemAudioCapture] Resample error: {}", e),
                        },
                        None => {
                            for &f in &raw_batch {
                                let scaled = (f * 32767.0).clamp(-32768.0, 32767.0);
                                frame_buffer.push(scaled as i16);
                            }
                        }
                    }
                    raw_batch.clear();
                }

                // Process in 20ms chunks through the two-stage gate
                while frame_buffer.len() >= chunk_size {
                    frame_scratch.clear();
                    frame_scratch.extend(frame_buffer.drain(0..chunk_size));

                    let (action, speech_ended) = suppressor.process(&frame_scratch);

                    match action {
                        FrameAction::Send(data) => {
                            let bytes = i16_slice_to_le_bytes(&data);
                            emitter.push(&bytes, &tsfn);
                        }
                        FrameAction::SendSilence => {
                            // Zero-filled bytes to keep streaming APIs alive.
                            let silence = vec![0u8; chunk_size * 2];
                            emitter.push(&silence, &tsfn);
                        }
                        FrameAction::Suppress => {
                            // Do nothing — bandwidth saving. A pending partial
                            // batch can age out via the timeout check below.
                        }
                    }

                    // Fire speech_ended callback on the exact transition frame.
                    // Flush any pending batch FIRST so STT sees the trailing audio
                    // before being told the utterance ended.
                    if speech_ended {
                        emitter.flush(&tsfn);
                        if let Some(ref se_tsfn) = speech_ended_tsfn {
                            se_tsfn.call(Ok(true), ThreadsafeFunctionCallMode::NonBlocking);
                        }
                    }
                }

                // Flush partial batch on timeout so trailing speech in light
                // traffic isn't held up.
                emitter.maybe_flush_timeout(&tsfn);

                // Keep the sleep small so we quickly read the ring buffer
                thread::sleep(Duration::from_millis(DSP_POLL_MS));
            }

            // Flush any remaining batched audio before exit.
            emitter.flush(&tsfn);
            println!("[SystemAudioCapture] DSP thread stopped.");
            // stream is dropped here → SpeakerStream::Drop calls stop_with_ch
        }));

        Ok(())
    }

    #[napi]
    pub fn stop(&mut self) {
        self.stop_signal.store(true, Ordering::SeqCst);
        if let Some(handle) = self.capture_thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for SystemAudioCapture {
    fn drop(&mut self) {
        self.stop();
    }
}

// ============================================================================
// MICROPHONE CAPTURE (CPAL)
//
// Design: The MicrophoneStream (CPAL handle) is recreated on every start()
// call. This guarantees the ring buffer consumer is always fresh, allowing
// seamless stop→start restart cycles (e.g. between meetings).
// ============================================================================

#[napi]
pub struct MicrophoneCapture {
    stop_signal: Arc<AtomicBool>,
    capture_thread: Option<thread::JoinHandle<()>>,
    /// Shared atomic EMITTED sample rate (16000 when resampling, else native).
    /// This is what callers declare to STT providers.
    sample_rate: Arc<AtomicU32>,
    /// Shared atomic NATIVE hardware rate — diagnostics / HFP detection only.
    native_sample_rate: Arc<AtomicU32>,
    /// Stores the requested device ID for recreation on restart.
    device_id: Option<String>,
    /// Holds the live CPAL stream. Recreated on each start().
    input: Option<microphone::MicrophoneStream>,
}

#[napi]
impl MicrophoneCapture {
    #[napi(constructor)]
    pub fn new(device_id: Option<String>) -> napi::Result<Self> {
        // Eagerly create the stream to detect device errors early and read the
        // native sample rate.
        let input = match microphone::MicrophoneStream::new(device_id.clone()) {
            Ok(i) => i,
            Err(e) => return Err(napi::Error::from_reason(format!("Failed: {}", e))),
        };

        let native_rate = input.sample_rate();
        println!(
            "[MicrophoneCapture] Initialized. Device: {:?}, Rate: {}Hz",
            device_id, native_rate
        );

        // Emitted rate is canonical 16kHz unless native is already 16kHz.
        let emitted_rate = if native_rate == CANONICAL_STT_RATE { native_rate } else { CANONICAL_STT_RATE };

        Ok(MicrophoneCapture {
            stop_signal: Arc::new(AtomicBool::new(false)),
            capture_thread: None,
            sample_rate: Arc::new(AtomicU32::new(emitted_rate)),
            native_sample_rate: Arc::new(AtomicU32::new(native_rate)),
            device_id,
            input: Some(input),
        })
    }

    /// EMITTED sample rate — the rate of the PCM handed to STT (16000 when the
    /// resampler is active). Declare THIS to STT providers.
    #[napi]
    pub fn get_sample_rate(&self) -> u32 {
        self.sample_rate.load(Ordering::Acquire)
    }

    /// NATIVE hardware rate (e.g. 24000 for AirPods HFP, 48000 built-in) — for
    /// diagnostics and HFP/Bluetooth-degradation detection only.
    #[napi]
    pub fn get_native_sample_rate(&self) -> u32 {
        self.native_sample_rate.load(Ordering::Acquire)
    }

    #[napi]
    pub fn start(
        &mut self,
        callback: ThreadsafeFunction<Buffer>,
        on_speech_ended: Option<ThreadsafeFunction<bool>>,
    ) -> napi::Result<()> {
        let tsfn = callback;
        let speech_ended_tsfn = on_speech_ended;

        self.stop_signal.store(false, Ordering::SeqCst);
        let stop_signal = self.stop_signal.clone();

        // If the stream was consumed by a previous start() cycle, recreate it.
        // This is the fix for the one-shot take_consumer() bug.
        if self.input.is_none() {
            println!("[MicrophoneCapture] Recreating CPAL stream for restart...");
            match microphone::MicrophoneStream::new(self.device_id.clone()) {
                Ok(i) => {
                    let rate = i.sample_rate();
                    self.native_sample_rate.store(rate, Ordering::Release);
                    let emitted = if rate == CANONICAL_STT_RATE { rate } else { CANONICAL_STT_RATE };
                    self.sample_rate.store(emitted, Ordering::Release);
                    self.input = Some(i);
                }
                Err(e) => {
                    return Err(napi::Error::from_reason(format!(
                        "[MicrophoneCapture] Failed to recreate stream: {}",
                        e
                    )));
                }
            }
        }

        let input_ref = self
            .input
            .as_mut()
            .ok_or_else(|| napi::Error::from_reason("Input missing"))?;

        input_ref
            .play()
            .map_err(|e| napi::Error::from_reason(format!("{}", e)))?;

        let native_rate = input_ref.sample_rate();
        self.native_sample_rate.store(native_rate, Ordering::Release);

        let mut consumer = input_ref
            .take_consumer()
            .ok_or_else(|| napi::Error::from_reason("Failed to get consumer"))?;

        // Hand the DSP thread a clone of the err_signal so we can surface
        // CPAL callback-thread errors (USB unplug, device reset, exclusive-
        // mode steal) to the JS layer instead of just logging to stderr.
        let err_signal = input_ref.err_signal();

        // DSP thread with silence suppression + WebRTC VAD
        self.capture_thread = Some(thread::spawn(move || {
            // Anti-aliased resampler native -> 16kHz. Passthrough if native is
            // already 16kHz or construction fails (declared rate always matches
            // the bytes — a mismatch is what produced garbled STT).
            let mut resampler: Option<Resampler> = if native_rate == CANONICAL_STT_RATE {
                None
            } else {
                match Resampler::new(native_rate as f64) {
                    Ok(r) => Some(r),
                    Err(e) => {
                        eprintln!("[MicrophoneCapture] Resampler init failed ({}); passthrough at {}Hz", e, native_rate);
                        None
                    }
                }
            };
            let emitted_rate = if resampler.is_some() { CANONICAL_STT_RATE } else { native_rate };

            let mut suppressor = SilenceSuppressor::new(SilenceSuppressionConfig {
                native_sample_rate: emitted_rate,
                ..SilenceSuppressionConfig::for_microphone()
            });

            // 20ms chunks at the EMITTED rate (320 samples at 16kHz).
            let chunk_size = (emitted_rate as usize / 1000) * 20;
            let mut frame_buffer: Vec<i16> = Vec::with_capacity(chunk_size * 4);
            let mut raw_batch: Vec<f32> = Vec::with_capacity(4096);
            // PERF: pre-allocated scratch — see SystemAudioCapture for rationale.
            let mut frame_scratch: Vec<i16> = Vec::with_capacity(chunk_size);
            // PERF: coalesce up to CHUNK_BATCH_COUNT frames into one tsfn call.
            let mut emitter = BatchEmitter::new(chunk_size * 2);

            println!("[MicrophoneCapture] DSP thread started (VAD + suppression active, native={}Hz, emitted={}Hz, chunk={})", native_rate, emitted_rate, chunk_size);

            loop {
                if stop_signal.load(Ordering::Relaxed) {
                    break;
                }

                // Surface any callback-thread error to JS exactly once. After
                // reporting, we keep looping so a subsequent device recovery
                // (e.g. user re-plugged the USB mic) is still observed via the
                // ringbuf — but main.ts will typically destroy + recreate this
                // capture on receiving the error. Flush any batched audio first
                // so partial trailing speech reaches STT before the error event.
                if let Ok(mut slot) = err_signal.lock() {
                    if let Some(msg) = slot.take() {
                        let full = format!("[MicrophoneCapture] CPAL error: {}", msg);
                        eprintln!("{}", full);
                        emitter.flush(&tsfn);
                        tsfn.call(
                            Err(napi::Error::from_reason(full)),
                            ThreadsafeFunctionCallMode::NonBlocking,
                        );
                    }
                }

                // 1. Drain ALL available samples from ring buffer (lock-free)
                while let Some(sample) = consumer.try_pop() {
                    raw_batch.push(sample);
                }

                // 2. Resample (anti-aliased) to 16kHz then i16, OR convert
                // f32 -> i16 directly when passthrough.
                if !raw_batch.is_empty() {
                    match resampler.as_mut() {
                        Some(r) => match r.resample_to_i16(&raw_batch) {
                            Ok(out) => frame_buffer.extend_from_slice(&out),
                            Err(e) => eprintln!("[MicrophoneCapture] Resample error: {}", e),
                        },
                        None => {
                            for &f in &raw_batch {
                                let scaled = (f * 32767.0).clamp(-32768.0, 32767.0);
                                frame_buffer.push(scaled as i16);
                            }
                        }
                    }
                    raw_batch.clear();
                }

                // 3. Process in 20ms chunks through the two-stage gate
                while frame_buffer.len() >= chunk_size {
                    frame_scratch.clear();
                    frame_scratch.extend(frame_buffer.drain(0..chunk_size));

                    let (action, speech_ended) = suppressor.process(&frame_scratch);

                    match action {
                        FrameAction::Send(data) => {
                            let bytes = i16_slice_to_le_bytes(&data);
                            emitter.push(&bytes, &tsfn);
                        }
                        FrameAction::SendSilence => {
                            let silence = vec![0u8; chunk_size * 2];
                            emitter.push(&silence, &tsfn);
                        }
                        FrameAction::Suppress => {
                            // Do nothing — partial batch can age out via timeout.
                        }
                    }

                    if speech_ended {
                        emitter.flush(&tsfn);
                        if let Some(ref se_tsfn) = speech_ended_tsfn {
                            se_tsfn.call(Ok(true), ThreadsafeFunctionCallMode::NonBlocking);
                        }
                    }
                }

                emitter.maybe_flush_timeout(&tsfn);

                // 4. Short sleep
                thread::sleep(Duration::from_millis(DSP_POLL_MS));
            }

            emitter.flush(&tsfn);
            println!("[MicrophoneCapture] DSP thread stopped.");
        }));

        Ok(())
    }

    #[napi]
    pub fn stop(&mut self) {
        self.stop_signal.store(true, Ordering::SeqCst);
        if let Some(handle) = self.capture_thread.take() {
            let _ = handle.join();
        }
        // Pause and destroy the CPAL stream so start() recreates it fresh.
        if let Some(ref input) = self.input {
            let _ = input.pause();
        }
        self.input = None;
    }
}

impl Drop for MicrophoneCapture {
    fn drop(&mut self) {
        self.stop();
    }
}

// ============================================================================
// AUDIO PROBE — unified napi surface for mic + speaker probe-mode
// ============================================================================

/// Internal enum holding the platform-specific probe backend.
enum ProbeInner {
    Mic(microphone::MicProbe),
    #[cfg(target_os = "windows")]
    Speaker(speaker::windows::SpeakerProbe),
}

/// Napi-exposed probe wrapper. JS creates one via `openAudioProbe("mic"|"speaker", deviceId?)`
/// and calls `play()`, `energyRecent()`, `takeBuffered()`, etc. without knowing
/// whether the backend is a CPAL input stream or a WASAPI loopback — both expose
/// the same probe-mode contract (no DSP, no STT feed, atomic handoff).
#[napi]
pub struct AudioProbe {
    inner: ProbeInner,
}

/// Napi return object for `takeBuffered` — the PCM pre-roll bytes and the
/// sample index of the first sample in that buffer.
#[napi(object)]
pub struct ProbeBuffer {
    /// f32 PCM samples as little-endian bytes (zero-copy cast via bytemuck).
    pub samples: Buffer,
    /// Sample index of the first sample in `samples`.
    pub start_index: i64,
}

/// Non-napi factory — callable from `#[cfg(test)]` with a `&str` kind.
/// The napi wrapper `open_audio_probe` delegates here.
pub fn open_probe(kind: &str, device_id: Option<String>) -> napi::Result<AudioProbe> {
    match kind {
        "mic" => {
            let probe = microphone::MicProbe::new(device_id)
                .map_err(|e| napi::Error::from_reason(format!("MicProbe open failed: {}", e)))?;
            Ok(AudioProbe {
                inner: ProbeInner::Mic(probe),
            })
        }
        #[cfg(target_os = "windows")]
        "speaker" => {
            let probe = speaker::windows::SpeakerProbe::new(device_id)
                .map_err(|e| napi::Error::from_reason(format!("SpeakerProbe open failed: {}", e)))?;
            Ok(AudioProbe {
                inner: ProbeInner::Speaker(probe),
            })
        }
        other => Err(napi::Error::from_reason(format!(
            "unknown kind '{}'",
            other
        ))),
    }
}

/// JS-facing factory: open a probe-mode capture.
/// `kind` is `"mic"` (all platforms) or `"speaker"` (Windows only).
#[napi]
pub fn open_audio_probe(kind: String, device_id: Option<String>) -> napi::Result<AudioProbe> {
    open_probe(&kind, device_id)
}

#[napi]
impl AudioProbe {
    /// Start capturing into the probe ring.
    /// Mic: starts the CPAL stream. Speaker (Windows): no-op (capture starts in constructor).
    #[napi]
    pub fn play(&self) -> napi::Result<()> {
        match &self.inner {
            ProbeInner::Mic(p) => p
                .play()
                .map_err(|e| napi::Error::from_reason(format!("{}", e))),
            #[cfg(target_os = "windows")]
            ProbeInner::Speaker(_) => Ok(()), // capture starts in new()
        }
    }

    /// Pause capturing.
    /// Mic: pauses the CPAL stream. Speaker (Windows): no-op.
    #[napi]
    pub fn pause(&self) -> napi::Result<()> {
        match &self.inner {
            ProbeInner::Mic(p) => p
                .pause()
                .map_err(|e| napi::Error::from_reason(format!("{}", e))),
            #[cfg(target_os = "windows")]
            ProbeInner::Speaker(_) => Ok(()),
        }
    }

    /// Multi-frame RMS energy over the most recent `frames` samples.
    #[napi]
    pub fn energy_recent(&self, frames: u32) -> f32 {
        match &self.inner {
            ProbeInner::Mic(p) => p.energy_recent(frames as usize),
            #[cfg(target_os = "windows")]
            ProbeInner::Speaker(p) => p.energy_recent(frames as usize),
        }
    }

    /// Atomic pre-roll handoff: given the winning latch's sample index,
    /// return one contiguous PCM run spanning `[latch - PROBE_PREROLL, latch)`
    /// plus the starting sample index of that run.
    ///
    /// ATOMIC HANDOFF: contiguous pre-roll, one sample counter, no seam.
    #[napi]
    pub fn take_buffered(&self, latch_index: i64) -> ProbeBuffer {
        let latch = latch_index as u64;
        let (samples, start_index) = match &self.inner {
            ProbeInner::Mic(p) => p.take_buffered(latch),
            #[cfg(target_os = "windows")]
            ProbeInner::Speaker(p) => p.take_buffered(latch),
        };
        ProbeBuffer {
            samples: Buffer::from(f32_slice_to_le_bytes(&samples)),
            start_index: start_index as i64,
        }
    }

    /// TRUTH: the device id ACTUALLY opened for capture, as reported by the
    /// platform backend after resolution completes. Empty string before that.
    #[napi]
    pub fn get_resolved_device_id(&self) -> String {
        match &self.inner {
            ProbeInner::Mic(_) => String::new(), // mic probe doesn't resolve device id
            #[cfg(target_os = "windows")]
            ProbeInner::Speaker(p) => p.resolved_device_id().to_string(),
        }
    }

    /// Native hardware sample rate of the probe stream.
    #[napi]
    pub fn get_sample_rate(&self) -> u32 {
        match &self.inner {
            ProbeInner::Mic(p) => p.sample_rate(),
            #[cfg(target_os = "windows")]
            ProbeInner::Speaker(p) => p.sample_rate(),
        }
    }

    /// Monotonic count of samples written since the probe was opened.
    #[napi]
    pub fn get_sample_index(&self) -> i64 {
        match &self.inner {
            ProbeInner::Mic(p) => p.sample_index() as i64,
            #[cfg(target_os = "windows")]
            ProbeInner::Speaker(p) => p.sample_index() as i64,
        }
    }
}

#[cfg(test)]
mod audio_probe_tests {
    use super::{f32_slice_to_le_bytes, open_probe};

    #[test]
    fn open_probe_rejects_unknown_kind() {
        let err = open_probe("bogus", None).expect_err("bogus kind must be rejected");
        assert!(err.reason.contains("unknown kind 'bogus'"));
    }

    #[test]
    fn f32_slice_to_le_bytes_matches_manual_encoding() {
        let samples = [1.0f32, -2.5, 0.0];
        let expected: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
        assert_eq!(f32_slice_to_le_bytes(&samples), expected);
    }
}

// ============================================================================
// DEVICE ENUMERATION
// ============================================================================

#[napi(object)]
pub struct AudioDeviceInfo {
    pub id: String,
    pub name: String,
}

#[napi]
pub fn get_input_devices() -> Vec<AudioDeviceInfo> {
    match microphone::list_input_devices() {
        Ok(devs) => devs
            .into_iter()
            .map(|(id, name)| AudioDeviceInfo { id, name })
            .collect(),
        Err(e) => {
            eprintln!("[get_input_devices] Error: {}", e);
            Vec::new()
        }
    }
}

#[napi]
pub fn get_output_devices() -> Vec<AudioDeviceInfo> {
    match speaker::list_output_devices() {
        Ok(devs) => devs
            .into_iter()
            .map(|(id, name)| AudioDeviceInfo { id, name })
            .collect(),
        Err(e) => {
            eprintln!("[get_output_devices] Error: {}", e);
            Vec::new()
        }
    }
}

/// Returns the platform-native ID of the current default output device.
/// macOS: CoreAudio device UID. Windows: WASAPI device id (eMultimedia/eConsole role).
/// Empty string on error or unsupported platform.
///
/// JS polls this every few seconds during an active meeting; when the value
/// changes, main.ts recreates SystemAudioCapture so the CoreAudio Tap follows
/// the new output route. Without this, switching output devices mid-meeting
/// (plug in headphones, swap AirPods, route to virtual cable) leaves the tap
/// bound to the original device, capturing silence.
#[napi]
pub fn get_default_output_device_id() -> String {
    speaker::default_output_device_uid()
}

/// Returns cpal's name for the current default input (microphone) device.
/// Empty string on error. Mic devices are identified by cpal device name
/// throughout this crate (see microphone::list_input_devices /
/// resolve_input_device), unlike the output side's platform-native
/// CoreAudio/WASAPI UID -- see default_input_device_uid()'s doc comment for
/// why.
///
/// JS polls this every few seconds during an active meeting (the new
/// DefaultInputWatcher, mic mirror of DefaultOutputWatcher above); when the
/// value changes, main.ts calls rebindMicrophoneCapture so capture follows
/// the new default input route instead of continuing to read from a
/// now-stale default device.
#[napi]
pub fn get_default_input_device_id() -> String {
    microphone::default_input_device_uid()
}
