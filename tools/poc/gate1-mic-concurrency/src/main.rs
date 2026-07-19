//! Gate 1 POC — concurrent CPAL mic-open spike.
//!
//! ⚠️ NON-PRODUCTION. THROWAWAY SPIKE CODE. DO NOT SHIP.
//!
//! Question this spike answers (design `docs/designs/audio-device-auto-selection.md`,
//! Section 7.1): can we open ALL input devices concurrently on Windows with no
//! contention?
//!
//! PASS: every opened input stream produces a nonzero sample count while running
//! concurrently for the full window, with no build/play errors on real devices.
//!
//! FALLBACK (Section 7.1) if this does not PASS: sequential OS-default-first
//! probing with pre-roll — open the OS-default input device first, capture a
//! short pre-roll buffer, and only then probe additional devices one at a time
//! instead of all at once.
//!
//! Not covered by the repo's normal quality bar. Not kept in sync with the main
//! codebase. Never wire this into the shipping app.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

/// A device we successfully opened and are streaming from.
struct OpenedDevice {
    name: String,
    samples: Arc<AtomicU64>,
    // Keep the stream alive for the duration of the run; dropping it stops
    // capture.
    _stream: cpal::Stream,
}

fn main() {
    let host = cpal::default_host();

    let devices: Vec<cpal::Device> = match host.input_devices() {
        Ok(devices) => devices.collect(),
        Err(e) => {
            eprintln!("FATAL: failed to enumerate input devices: {e}");
            std::process::exit(2);
        }
    };

    if devices.is_empty() {
        eprintln!("FATAL: no input devices found during enumeration");
        std::process::exit(2);
    }

    let mut opened: Vec<OpenedDevice> = Vec::new();
    let mut errors: Vec<String> = Vec::new();

    for device in devices {
        let name = device
            .name()
            .unwrap_or_else(|_| "<unknown device>".to_string());

        let config = match device.default_input_config() {
            Ok(config) => config,
            Err(e) => {
                errors.push(format!("{name}: default_input_config failed: {e}"));
                continue;
            }
        };

        let samples = Arc::new(AtomicU64::new(0));
        let samples_for_callback = Arc::clone(&samples);

        let err_name = name.clone();
        let err_fn = move |err: cpal::StreamError| {
            eprintln!("stream error on {err_name}: {err}");
        };

        let stream_result = device.build_input_stream(
            &config.config(),
            move |data: &[f32], _: &cpal::InputCallbackInfo| {
                samples_for_callback.fetch_add(data.len() as u64, Ordering::Relaxed);
            },
            err_fn,
            None,
        );

        let stream = match stream_result {
            Ok(stream) => stream,
            Err(e) => {
                errors.push(format!("{name}: build_input_stream failed: {e}"));
                continue;
            }
        };

        if let Err(e) = stream.play() {
            errors.push(format!("{name}: play failed: {e}"));
            continue;
        }

        opened.push(OpenedDevice {
            name,
            samples,
            _stream: stream,
        });
    }

    if opened.is_empty() {
        eprintln!("ERRORS:");
        for e in &errors {
            eprintln!("  {e}");
        }
        println!("VERDICT: FAIL (no device opened)");
        return;
    }

    // Run all opened streams concurrently for a fixed window.
    std::thread::sleep(Duration::from_secs(10));

    println!("SAMPLE COUNTS:");
    let mut any_zero = false;
    for dev in &opened {
        let count = dev.samples.load(Ordering::Relaxed);
        if count == 0 {
            any_zero = true;
        }
        println!("  {}: samples={count}", dev.name);
    }

    println!("ERRORS:");
    for e in &errors {
        println!("  {e}");
    }

    if any_zero {
        println!(
            "VERDICT: FAIL (at least one opened stream produced zero samples — possible contention)"
        );
    } else if !errors.is_empty() {
        println!("VERDICT: PARTIAL (some devices errored on open, but all opened streams produced samples)");
    } else {
        println!("VERDICT: PASS (all opened streams produced samples concurrently)");
    }
}
