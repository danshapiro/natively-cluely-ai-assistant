#!/usr/bin/env python3
"""Leg A: parakeet-tdt-0.6b-v3 chunked-TDT windowed re-decode (winpepper replication).

Faithful Python port of winpepper's ParakeetStreamingSession (documented BROKEN there:
every post-first chunk's joint collapses to blank on the int8 model; we run fp32).
EXPECTED OUTCOME: blank-collapse. The per-clip 'degenerate' honesty flag records it;
streaming output is NEVER silently replaced with batch output.
Free/local -- records $0 ledger entries only.
"""
import json, os, sys, time, wave
from pathlib import Path

import numpy as np

OUT = Path(os.environ.get("STT_EVAL_OUT", "/tmp/stt-eval"))
SR = 16000
PREEMPH = 0.97
N_FFT = 512
HOP = 160
WIN = 400
N_MELS = 128
CHUNK_MEL_FRAMES = 200        # 2.0 s  (winpepper ParakeetStreamingSession default)
LEFT_CTX_MEL_FRAMES = 100     # 1.0 s, re-encoded every chunk then discarded
RMS_GATE = 0.002
FRAME_SAMPLES = 800           # 50 ms push buffers (winpepper bench)
MAX_TOKENS_PER_STEP = 10


def _slaney_mel_bank():
    """[N_MELS, N_FFT//2+1] Slaney-scale, Slaney-normalized filterbank (librosa-compatible)."""
    def hz_to_mel(f):
        f = np.asarray(f, dtype=np.float64)
        mel = f / (200.0 / 3.0)
        log_reg = f >= 1000.0
        mel = np.where(log_reg, 15.0 + np.log(np.maximum(f, 1e-10) / 1000.0) / (np.log(6.4) / 27.0), mel)
        return mel
    def mel_to_hz(m):
        m = np.asarray(m, dtype=np.float64)
        f = m * (200.0 / 3.0)
        log_reg = m >= 15.0
        return np.where(log_reg, 1000.0 * np.exp((np.log(6.4) / 27.0) * (m - 15.0)), f)
    n_bins = N_FFT // 2 + 1
    fft_hz = np.linspace(0, SR / 2, n_bins)
    mel_pts = mel_to_hz(np.linspace(hz_to_mel(0.0), hz_to_mel(SR / 2), N_MELS + 2))
    bank = np.zeros((N_MELS, n_bins))
    for m in range(N_MELS):
        lo, ctr, hi = mel_pts[m], mel_pts[m + 1], mel_pts[m + 2]
        up = (fft_hz - lo) / max(ctr - lo, 1e-10)
        down = (hi - fft_hz) / max(hi - ctr, 1e-10)
        bank[m] = np.maximum(0.0, np.minimum(up, down)) * (2.0 / (hi - lo))   # Slaney norm
    return bank.astype(np.float32)


_MEL_BANK = None


def log_mel(samples):
    """Raw (UN-normalized) log-mel features, [T, 128] float32. T = len(samples)//HOP + 1."""
    global _MEL_BANK
    if _MEL_BANK is None:
        _MEL_BANK = _slaney_mel_bank()
    x = np.asarray(samples, dtype=np.float32)
    n_frames = len(x) // HOP + 1
    if len(x):
        x = np.concatenate([x[:1], x[1:] - PREEMPH * x[:-1]])
    x = np.pad(x, (N_FFT // 2, N_FFT // 2))
    win = np.zeros(N_FFT, dtype=np.float32)
    win[56:56 + WIN] = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(WIN) / (WIN - 1))).astype(np.float32)
    idx = np.arange(n_frames)[:, None] * HOP + np.arange(N_FFT)[None, :]
    frames = x[idx] * win
    spec = np.abs(np.fft.rfft(frames, n=N_FFT, axis=1)).astype(np.float32) ** 2
    mel = spec @ _MEL_BANK.T
    return np.log(np.maximum(mel + 2.0 ** -24, 1e-30)).astype(np.float32)


MEL_MARGIN_FRAMES = 4         # left margin so windowed recompute matches full recompute


def incremental_mel(kept, mel_done, n_complete):
    """Frames [mel_done, n_complete) of log_mel(kept), from a trailing window only.

    Replaces O(n^2) full-buffer recompute in the paced loop (benchmarked ~5.2 s/call
    at a 900 s buffer -- blows the 50 ms deadline; this stays ~10-15 ms flat).
    Matches log_mel(kept)[mel_done:n_complete]: the first MEL_MARGIN_FRAMES slice
    frames absorb the preemphasis/zero-pad boundary (window reaches back 256 samples
    = <2 hops; margin 4 is safely past it) and are dropped.
    """
    if n_complete <= mel_done:
        return np.zeros((0, N_MELS), np.float32)
    if mel_done < MEL_MARGIN_FRAMES:
        return log_mel(kept)[mel_done:n_complete]
    start_frame = mel_done - MEL_MARGIN_FRAMES
    lm = log_mel(kept[start_frame * HOP:])
    return lm[MEL_MARGIN_FRAMES:MEL_MARGIN_FRAMES + (n_complete - mel_done)]


class RunningNorm:
    """winpepper RunningMelNormalizer: per-bin one-pass sum/sumSq, ddof=1, eps on STD."""

    def __init__(self, n_mels=N_MELS):
        self.count = 0
        self.sum = np.zeros(n_mels, np.float64)
        self.sumsq = np.zeros(n_mels, np.float64)

    def add(self, frames):
        f = frames.astype(np.float64)
        self.count += f.shape[0]
        self.sum += f.sum(axis=0)
        self.sumsq += (f * f).sum(axis=0)

    def normalize(self, frames):
        mean = self.sum / max(self.count, 1)
        var = np.maximum((self.sumsq - self.count * mean * mean) / max(self.count - 1, 1), 0.0)
        return ((frames - mean) / (np.sqrt(var) + 1e-5)).astype(np.float32)


class RmsGate:
    """Drops entire pushed buffers until the first with RMS >= threshold, then latches open."""

    def __init__(self, threshold=RMS_GATE):
        self.open = False
        self.threshold = threshold

    def push(self, buf):
        if not self.open:
            if buf is None or len(buf) == 0:
                return None
            rms = float(np.sqrt(np.mean(buf.astype(np.float64) ** 2)))
            if rms < self.threshold:
                return None
            self.open = True
        return buf


def derive_F(t_in, t_out):
    """Empirical subsampling factor from the FIRST encode (winpepper :198-204)."""
    return (t_in - 1) // (t_out - 1) if t_out > 1 else 8


def expected_enc_frames(t_in, F):
    return (t_in - 1) // F + 1


def discard_frames(ctx_len, F):
    """Encoder frames to discard for a re-encoded left context (exact, not proportional)."""
    return 0 if ctx_len == 0 else (ctx_len - 1) // F + 1


class TdtState:
    def __init__(self, blank_id):
        self.h = np.zeros((2, 1, 640), np.float32)
        self.c = np.zeros((2, 1, 640), np.float32)
        self.last_token = blank_id
        self.carry_advance = 0


def decode_frames(joint, enc, valid_start, valid_len, state, vocab_size, blank_id):
    """TDT greedy decode over enc[:, :, valid_start : valid_start+valid_len).

    Carries LSTM state / last token across calls; duration-head overshoot past the
    valid region is stored in state.carry_advance (winpepper TdtGreedyDecoder).
    """
    tokens = []
    limit = valid_len
    t = state.carry_advance
    state.carry_advance = 0
    emitted = 0
    while t < limit:
        frame = enc[:, :, valid_start + t: valid_start + t + 1]
        logits, h2, c2 = joint(frame, state.last_token, state.h, state.c)
        tok = int(np.argmax(logits[:vocab_size]))
        dur = int(np.argmax(logits[vocab_size:]))
        if tok != blank_id:
            tokens.append(tok)
            state.h, state.c, state.last_token = h2, c2, tok
            emitted += 1
        if dur > 0:
            t += dur
            emitted = 0
        elif tok == blank_id or emitted >= MAX_TOKENS_PER_STEP:
            t += 1
            emitted = 0
        # else: non-blank with dur==0 and emitted < max -> re-query same frame
    state.carry_advance = max(0, t - limit)
    return tokens


class ChunkedTranscriber:
    """winpepper ParakeetStreamingSession: windowed re-encode + carried TDT decode.

    encode: callable([T,128] normalized float32) -> (enc [1,1024,T'], valid_len int)
    joint:  callable(enc_frame [1,1024,1], token, h, c) -> (logits_1d, h2, c2)
    """

    def __init__(self, encode, joint, vocab, blank_id):
        self.encode = encode
        self.joint = joint
        self.vocab = vocab
        self.blank_id = blank_id
        self.norm = RunningNorm()
        self.state = TdtState(blank_id)
        self.pending = np.zeros((0, N_MELS), np.float32)
        self.context = np.zeros((0, N_MELS), np.float32)
        self.tokens = []
        self.chunk_token_counts = []
        self.segments = []           # per-chunk {chunkIdx, nTokens, text}
        self.F = None
        self.finished = False

    def _encode_and_decode(self, chunk):
        self.norm.add(chunk)                                   # running stats see ONLY the new chunk
        with_ctx = np.concatenate([self.context, chunk], axis=0)
        feats = self.norm.normalize(with_ctx)
        enc, valid = self.encode(feats)
        t_in, t_out = with_ctx.shape[0], enc.shape[2]
        if self.F is None:
            self.F = derive_F(t_in, t_out)
        assert expected_enc_frames(t_in, self.F) == t_out, \
            f"subsampling assert failed: T={t_in} F={self.F} enc={t_out}"
        discard = discard_frames(self.context.shape[0], self.F)
        valid_len = min(t_out, valid) - discard
        toks = decode_frames(self.joint, enc, discard, max(valid_len, 0),
                             self.state, len(self.vocab), self.blank_id) if valid_len > 0 else []
        self.tokens.extend(toks)
        self.chunk_token_counts.append(len(toks))
        self.segments.append({"chunkIdx": len(self.chunk_token_counts) - 1,
                              "melFrames": int(chunk.shape[0]), "nTokens": len(toks),
                              "text": detok(toks, self.vocab)})
        # context roll: last 100 mel frames of already-encoded audio
        self.context = np.concatenate([self.context, chunk], axis=0)[-LEFT_CTX_MEL_FRAMES:]

    def process_mel(self, frames):
        self.pending = np.concatenate([self.pending, frames], axis=0)
        while self.pending.shape[0] >= CHUNK_MEL_FRAMES:
            chunk, self.pending = self.pending[:CHUNK_MEL_FRAMES], self.pending[CHUNK_MEL_FRAMES:]
            self._encode_and_decode(chunk)

    def finish(self):
        if self.pending.shape[0] > 0:                          # tail: no minimum size
            self._encode_and_decode(self.pending)
            self.pending = np.zeros((0, N_MELS), np.float32)
        self.finished = True

    @property
    def degenerate(self):
        """winpepper _blankCollapse rule: any POST-FIRST encode emitting zero tokens,
        or a totally empty streamed transcript."""
        post_first = self.chunk_token_counts[1:]
        return (any(c == 0 for c in post_first) or sum(self.chunk_token_counts) == 0)


def detok(ids, vocab):
    return "".join(vocab[i] for i in ids).replace("\u2581", " ").strip()


def load_sessions():
    """ONNX sessions from the HF cache the batch leg already populated (fp32 files)."""
    import onnxruntime as ort
    from huggingface_hub import snapshot_download
    repo = "istupakov/parakeet-tdt-0.6b-v3-onnx"
    pats = ["encoder-model.onnx", "encoder-model.onnx.data",
            "decoder_joint-model.onnx", "vocab.txt", "config.json"]
    try:
        d = snapshot_download(repo, allow_patterns=pats, local_files_only=True)
    except Exception:
        d = snapshot_download(repo, allow_patterns=pats)   # cache miss -> download
    opts = ort.SessionOptions()
    enc_sess = ort.InferenceSession(os.path.join(d, "encoder-model.onnx"),
                                    opts, providers=["CPUExecutionProvider"])
    dj_sess = ort.InferenceSession(os.path.join(d, "decoder_joint-model.onnx"),
                                   opts, providers=["CPUExecutionProvider"])
    vocab = [ln.rstrip("\n") for ln in open(os.path.join(d, "vocab.txt"), encoding="utf-8")]
    # defensive: "token id" pair format -> strip trailing index column if present
    if all(" " in ln and ln.rsplit(" ", 1)[1].isdigit() for ln in vocab[:5]):
        vocab = [ln.rsplit(" ", 1)[0] for ln in vocab]
    blank_id = len(vocab) - 1                               # blank = last vocab line
    enc_out_names = [o.name for o in enc_sess.get_outputs()]
    dj_out_names = [o.name for o in dj_sess.get_outputs()]

    def encode(feats):                                       # [T,128] -> ([1,1024,T'], valid)
        res = dict(zip(enc_out_names, enc_sess.run(None, {
            "audio_signal": feats.T[None].astype(np.float32),   # feature-major [1,128,T]
            "length": np.array([feats.shape[0]], np.int64)})))
        return res["outputs"], int(res["encoded_lengths"][0])

    def joint(enc_frame, token, h, c):
        res = dict(zip(dj_out_names, dj_sess.run(None, {
            "encoder_outputs": enc_frame.astype(np.float32),
            "targets": np.array([[token]], np.int32),
            "target_length": np.array([1], np.int32),
            "input_states_1": h, "input_states_2": c})))
        return res["outputs"].reshape(-1), res["output_states_1"], res["output_states_2"]

    return encode, joint, vocab, blank_id


def read_wav16k(path):
    with wave.open(str(path), "rb") as w:
        assert w.getframerate() == SR and w.getnchannels() == 1 and w.getsampwidth() == 2
        data = w.readframes(w.getnframes())
    return np.frombuffer(data, dtype=np.int16).astype(np.float32) / 32768.0


def add_spend_zero(leg, note):
    """$0 ledger entry -- spend-ledger discipline for local legs (schema mirrors adjudicate.py)."""
    p = Path(os.environ.get("STT_EVAL_OUT", "")) / "spend.jsonl" if os.environ.get("STT_EVAL_OUT") \
        else Path.home() / ".local/state/stt-eval/spend.jsonl"
    p.parent.mkdir(parents=True, exist_ok=True)
    with open(p, "a", encoding="utf-8") as f:
        f.write(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                            "leg": leg, "usd": 0.0, "note": note}) + "\n")


def gated_samples(samples):
    """Apply the 50ms-buffer RMS gate to the whole clip (leading-silence drop, then latch)."""
    gate = RmsGate()
    kept = [buf for off in range(0, len(samples), FRAME_SAMPLES)
            if (buf := gate.push(samples[off:off + FRAME_SAMPLES])) is not None]
    return np.concatenate(kept) if kept else np.zeros(0, np.float32)


def write_artifacts(prov, clip_id, ct, meta, out_root=None):
    root = (out_root or OUT) / "transcripts" / prov
    root.mkdir(parents=True, exist_ok=True)
    text = detok(ct.tokens, ct.vocab)
    (root / f"{clip_id}.txt").write_text(text + "\n", encoding="utf-8")
    with open(root / f"{clip_id}.segments.jsonl", "w", encoding="utf-8") as f:
        for seg in ct.segments:
            f.write(json.dumps(seg) + "\n")
    meta = dict(meta, degenerate=ct.degenerate, chunks=len(ct.chunk_token_counts),
                zeroTokenChunksPostFirst=sum(1 for c in ct.chunk_token_counts[1:] if c == 0),
                streamedTokenCount=len(ct.tokens), subsamplingF=ct.F)
    (root / f"{clip_id}.meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    return text


def run_accuracy(clip_ids, smoke=False):
    encode, joint, vocab, blank_id = load_sessions()
    manifest = json.loads((OUT / "audio" / "manifest.json").read_text())
    clips = {c["clipId"]: c for c in manifest["clips"]}
    for cid in clip_ids:
        samples = read_wav16k(clips[cid]["wav16k"])
        if smoke:
            samples = samples[: SR * 30]
        audio_s = len(samples) / SR
        t0 = time.monotonic()
        ct = ChunkedTranscriber(encode, joint, vocab, blank_id)
        mel = log_mel(gated_samples(samples))               # pace-independent: full mel upfront
        ct.process_mel(mel)
        ct.finish()
        wall = time.monotonic() - t0
        prov = "parakeet-stream"
        out_root = OUT / "smoke" if smoke else OUT
        text = write_artifacts(prov, cid, ct,
                               {"provider": prov, "clip": cid, "mode": "accuracy",
                                "model": "istupakov/parakeet-tdt-0.6b-v3-onnx (fp32)",
                                "audioSeconds": audio_s, "wallSeconds": round(wall, 2),
                                "rtf": round(wall / audio_s, 4),
                                "notes": "fp32 ONNX (winpepper's collapse finding was on int8)"},
                               out_root=out_root)
        print(f"{cid}: chunks={len(ct.chunk_token_counts)} tokens={len(ct.tokens)} "
              f"degenerate={ct.degenerate} rtf={wall/audio_s:.3f} words={len(text.split())}")
    if not smoke:
        add_spend_zero("parakeet-stream", "local accuracy run, 3 clips")


def run_latency(clip_id="clip1"):
    """Real-time paced run: 50ms frames on an absolute-deadline schedule; incremental mel."""
    encode, joint, vocab, blank_id = load_sessions()
    manifest = json.loads((OUT / "audio" / "manifest.json").read_text())
    clips = {c["clipId"]: c for c in manifest["clips"]}
    samples = read_wav16k(clips[clip_id]["wav16k"])
    audio_s = len(samples) / SR
    ct = ChunkedTranscriber(encode, joint, vocab, blank_id)
    gate = RmsGate()
    trace_path = OUT / "traces" / f"parakeet-stream-latency-{clip_id}.jsonl"
    trace_path.parent.mkdir(parents=True, exist_ok=True)
    trace = open(str(trace_path) + ".partial", "w", encoding="utf-8")
    tr = lambda **o: trace.write(json.dumps({"tWall": time.time(), **o}) + "\n")
    kept = np.zeros(0, np.float32)
    mel_done = 0                       # complete mel frames already processed
    first_interim_t = None
    cpu0, t_start = time.process_time(), time.monotonic()
    tr(ev="feed_start")
    for i, (off, n) in enumerate([(o, min(FRAME_SAMPLES, len(samples) - o))
                                  for o in range(0, len(samples), FRAME_SAMPLES)]):
        deadline = t_start + off / SR
        now = time.monotonic()
        if now < deadline:
            time.sleep(deadline - now)
        buf = gate.push(samples[off:off + n])
        if buf is not None:
            kept = np.concatenate([kept, buf])
        # complete frames: right context of 256 padded samples must have arrived
        n_complete = max(0, (len(kept) - N_FFT // 2) // HOP + 1)
        if n_complete - mel_done >= CHUNK_MEL_FRAMES:
            mel = incremental_mel(kept, mel_done, n_complete)   # windowed: full-buffer log_mel
            mel_done = n_complete                               # measured ~5.2 s/call at 900 s -> would blow 50 ms deadlines
            had = len(ct.tokens)
            ct.process_mel(mel)
            if len(ct.tokens) > had and first_interim_t is None:
                first_interim_t = time.monotonic()
                tr(ev="first_interim", audioMs=int(off / SR * 1000))
    t_last = time.monotonic()
    tr(ev="last_sample", audioMs=int(audio_s * 1000))
    if len(kept):
        mel = incremental_mel(kept, mel_done, len(kept) // HOP + 1)
        ct.process_mel(mel)
    ct.finish()
    t_final = time.monotonic()
    cpu = time.process_time() - cpu0
    tr(ev="final")
    trace.close()
    os.replace(str(trace_path) + ".partial", trace_path)    # commit-on-success
    meta = {"provider": "parakeet-stream-latency", "clip": clip_id, "mode": "latency",
            "model": "istupakov/parakeet-tdt-0.6b-v3-onnx (fp32)",
            "audioSeconds": audio_s, "wallSeconds": round(t_final - t_start, 2),
            "rtf": round((t_final - t_start) / audio_s, 4),
            "ttfiMs": round((first_interim_t - t_start) * 1000, 1) if first_interim_t else None,
            "postStopMs": round((t_final - t_last) * 1000, 1),
            "feedRtfCpu": round(cpu / audio_s, 4),
            "feedRtfWall": round((t_final - t_start) / audio_s, 4),
            "notes": "real-time 50ms-frame pacing; mel computed incrementally on complete frames"}
    write_artifacts("parakeet-stream-latency", clip_id, ct, meta)
    add_spend_zero("parakeet-stream-latency", "local latency run, clip1 real-time")
    print(json.dumps({k: meta[k] for k in ("ttfiMs", "postStopMs", "feedRtfCpu", "rtf")}))


def selftest():
    # --- mel frame count math: frames = len // 160 + 1
    for n in (16000, 16001, 15999, 800):
        assert log_mel(np.zeros(n, np.float32)).shape == (n // HOP + 1, N_MELS), n
    # --- mel parity vs onnx-asr reference. The reference applies masked CMVN: stats over
    #     only the first features_lens = len//160 valid frames (one FEWER than our
    #     T = len//160 + 1), with ddof=1 (see installed numpy_preprocessor.py). The harness
    #     below mirrors that exactly on our raw mels; a full-T/ddof=0 harness produces
    #     max|diff| ~ 2.9 on this signal even when log_mel itself is correct.
    from onnx_asr.preprocessors.numpy_preprocessor import NemoPreprocessorNumpy   # validated on onnx-asr 0.12.0: (1,16000)->(1,128,101); NOT re-exported from onnx_asr.preprocessors
    ref_pre = NemoPreprocessorNumpy("nemo128")
    rng = np.random.default_rng(0)
    sig = (0.1 * np.sin(2 * np.pi * 440 * np.arange(16000) / SR)
           + 0.01 * rng.standard_normal(16000)).astype(np.float32)
    res = ref_pre(sig[None, :], np.array([16000], dtype=np.int64))
    ref = res[0] if isinstance(res, tuple) else res
    ref_len = res[1] if isinstance(res, tuple) else np.array([ref.shape[2]])
    ours = log_mel(sig)                                   # [T,128] raw
    valid = int(ref_len[0])                               # reference masks CMVN to len//160 frames
    mean = ours[:valid].mean(axis=0)
    std = ours[:valid].std(axis=0, ddof=1)
    ours_cmvn = ((ours - mean) / (std + 1e-5)).T[None]    # [1,128,T]
    assert ref.shape == ours_cmvn.shape, (ref.shape, ours_cmvn.shape)
    diff = float(np.abs(ref[0, :, :valid] - ours_cmvn[0, :, :valid]).max())
    assert diff < 0.02, f"mel parity vs onnx-asr failed: max|diff|={diff}"
    # --- incremental mel (Task 4 latency mode): windowed trailing recompute == full recompute
    sig2 = (0.05 * rng.standard_normal(SR * 4)).astype(np.float32)
    full = log_mel(sig2)
    for done, upto in ((0, 3), (3, 50), (50, 201), (201, full.shape[0])):
        inc = incremental_mel(sig2, done, upto)
        assert inc.shape == (upto - done, N_MELS), (done, upto, inc.shape)
        assert float(np.abs(inc - full[done:upto]).max()) < 1e-5, (done, upto)
    # --- running normalizer: after seeing ALL data, matches whole-utterance stats (ddof=1)
    data = rng.standard_normal((300, N_MELS)).astype(np.float32) * 3 + 5
    rn = RunningNorm()
    rn.add(data[:200]); rn.add(data[200:])
    got = rn.normalize(data)
    mean64 = data.astype(np.float64).mean(axis=0)
    var64 = data.astype(np.float64).var(axis=0, ddof=1)
    want = ((data - mean64) / (np.sqrt(var64) + 1e-5)).astype(np.float32)
    assert float(np.abs(got - want).max()) < 1e-4
    # --- running normalizer is running: stats after first add differ from final
    rn2 = RunningNorm(); rn2.add(data[:200])
    assert float(np.abs(rn2.normalize(data[:200]) - rn.normalize(data[:200])).max()) > 1e-6
    # --- RMS gate: drops whole quiet buffers, latches open on first loud one
    g = RmsGate()
    quiet = np.full(800, 0.001, np.float32)
    loud = np.full(800, 0.01, np.float32)
    assert g.push(quiet) is None
    assert g.push(loud) is loud
    assert g.push(quiet) is quiet        # latched: quiet buffers pass afterwards
    # --- subsampling math (winpepper EncodeAndDecode)
    assert derive_F(300, 38) == 8            # (300-1)//(38-1) = 8
    assert derive_F(200, 1) == 8             # documented fallback when encFrames <= 1
    assert expected_enc_frames(300, 8) == 38  # floor((T-1)/F)+1
    assert expected_enc_frames(200, 8) == 25
    assert discard_frames(0, 8) == 0
    assert discard_frames(100, 8) == 13      # (100-1)//8 + 1 -- NOT round(100/8)=12
    assert discard_frames(4, 8) == 1
    # --- TDT greedy decode with a scripted stub joint
    V, D = 5, 5                              # 5 tokens (blank=4), durations 0..4
    blank = 4

    def script_joint(script):
        """script: list of (token, duration) returned in order per joint call."""
        calls = {"i": 0}
        def joint(enc_frame, token, h, c):
            tok, dur = script[min(calls["i"], len(script) - 1)]
            calls["i"] += 1
            logits = np.full(V + D, -10.0, np.float32)
            logits[tok] = 10.0
            logits[V + dur] = 10.0
            return logits, h + 1, c + 1
        return joint

    enc = np.zeros((1, 1024, 10), np.float32)
    # a) plain advance: non-blank dur=2, then blanks dur=1 to the end
    st = TdtState(blank)
    toks = decode_frames(script_joint([(1, 2)] + [(blank, 1)] * 20), enc, 0, 10, st, V, blank)
    assert toks == [1] and st.last_token == 1 and st.carry_advance == 0
    assert float(st.h.max()) == 1.0          # state advanced exactly once (on the non-blank)
    # b) blank with dur=0 advances by 1 (blank-or-maxed rule)
    st = TdtState(blank)
    toks = decode_frames(script_joint([(blank, 0)] * 20), enc, 0, 10, st, V, blank)
    assert toks == [] and st.last_token == blank
    # c) non-blank dur=0 re-queries same frame; MAX_TOKENS_PER_STEP forces advance
    st = TdtState(blank)
    toks = decode_frames(script_joint([(2, 0)] * 200), enc, 0, 2, st, V, blank)
    assert len(toks) == 2 * MAX_TOKENS_PER_STEP   # 10 emissions per frame, 2 frames
    # d) duration overshoot -> CarryAdvance into next chunk
    st = TdtState(blank)
    toks = decode_frames(script_joint([(1, 4)] * 20), enc, 0, 2, st, V, blank)
    # t: 0 -> 4 (emit) -> exit; carry = 4 - 2 = 2
    assert toks == [1] and st.carry_advance == 2
    toks2 = decode_frames(script_joint([(blank, 1)] * 20), enc, 0, 10, st, V, blank)
    assert st.carry_advance == 0 and toks2 == []
    # e) ChunkedTranscriber: degenerate flag = any POST-FIRST encode with zero tokens
    def fake_encode(feats):   # [T,128] -> ([1,1024,T'], T') with F=8
        t_out = (feats.shape[0] - 1) // 8 + 1
        return np.zeros((1, 1024, t_out), np.float32), t_out
    # first chunk emits, second chunk all-blank -> degenerate
    emitting = [(1, 1)] * 3 + [(blank, 1)] * 100          # 3 tokens then blanks
    silent = [(blank, 1)] * 200
    ct = ChunkedTranscriber(fake_encode, script_joint(emitting + silent), ["a", "b", "c", "d", "<blk>"], blank)
    ct.process_mel(np.zeros((CHUNK_MEL_FRAMES, N_MELS), np.float32))   # chunk 1
    ct.process_mel(np.zeros((CHUNK_MEL_FRAMES, N_MELS), np.float32))   # chunk 2 (all blank)
    ct.finish()
    assert ct.chunk_token_counts[0] > 0 and ct.chunk_token_counts[1] == 0
    assert ct.degenerate is True and ct.F == 8
    # f) all chunks emitting -> NOT degenerate
    ct2 = ChunkedTranscriber(fake_encode, script_joint([(1, 1)] * 10000), ["a", "b", "c", "d", "<blk>"], blank)
    ct2.process_mel(np.zeros((CHUNK_MEL_FRAMES, N_MELS), np.float32))
    ct2.process_mel(np.zeros((CHUNK_MEL_FRAMES, N_MELS), np.float32))
    ct2.finish()
    assert ct2.degenerate is False
    # g) pending buffering: partial chunks held until 200 frames accumulate; tail any size
    ct3 = ChunkedTranscriber(fake_encode, script_joint([(blank, 1)] * 10000), ["a", "b", "c", "d", "<blk>"], blank)
    ct3.process_mel(np.zeros((150, N_MELS), np.float32))
    assert ct3.chunk_token_counts == []       # not enough frames yet
    ct3.process_mel(np.zeros((60, N_MELS), np.float32))
    assert len(ct3.chunk_token_counts) == 1   # 210 >= 200 -> one chunk decoded, 10 pending
    ct3.finish()                              # 10-frame tail encoded (no minimum size)
    assert len(ct3.chunk_token_counts) == 2
    print("parakeet_stream selftest OK")


def main():
    argv = sys.argv[1:]
    if "--selftest" in argv:
        return selftest()
    if "--smoke" in argv:
        return run_accuracy(["clip1"], smoke=True)
    mode = argv[argv.index("--mode") + 1] if "--mode" in argv else "accuracy"
    clip = argv[argv.index("--clip") + 1] if "--clip" in argv else None
    if mode == "accuracy":
        return run_accuracy([clip] if clip else ["clip1", "clip2", "clip3"])
    if mode == "latency":
        return run_latency(clip or "clip1")
    raise SystemExit(f"unknown --mode {mode}")


if __name__ == "__main__":
    main()
