// Ported logic
use crate::audio_config::RING_BUFFER_SAMPLES;
use anyhow::Result;
use ringbuf::{
    traits::{Producer, Split},
    HeapCons, HeapProd, HeapRb,
};
use std::collections::VecDeque;
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::Duration;
use tracing::error;
use wasapi::{get_default_device, DeviceCollection, Direction, SampleType, ShareMode, WaveFormat};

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
