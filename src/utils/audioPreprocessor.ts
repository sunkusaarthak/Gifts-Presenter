/**
 * Audio Pre-Processing for Offline Whisper Alignment:
 * 1. Decodes native audio buffer.
 * 2. Extracts center vocal channel (Mid = 0.5 * (Left + Right)) to suppress hard-panned instrumentation.
 * 3. Resamples precisely to 16,000 Hz using hardware-accelerated OfflineAudioContext.
 * 4. Applies 85Hz highpass filter (removes rumble/sub-bass) + 2500Hz presence boost (clarifies vocal formants).
 */
export async function extract16kSpeechPcm(
  audioRelativePath: string,
  signal?: AbortSignal,
): Promise<{ pcm: Float32Array; duration: number }> {
  const rawBytes = await window.satsangAPI.readAudioBuffer(audioRelativePath);
  signal?.throwIfAborted();
  const decodeCtx = new AudioContext();

  try {
    const decoded = await decodeCtx.decodeAudioData(rawBytes);
    signal?.throwIfAborted();
    const duration = decoded.duration;
    const numChannels = decoded.numberOfChannels;

    // 2. Resample to 16000 Hz using OfflineAudioContext with vocal enhancement filters
    const targetRate = 16000;
    const targetLength = Math.max(1, Math.ceil(duration * targetRate));
    const offlineCtx = new OfflineAudioContext(1, targetLength, targetRate);

    const src = offlineCtx.createBufferSource();
    src.buffer = decoded;

    // 85Hz High-pass filter to eliminate stage rumble & sub-bass instruments
    const hpFilter = offlineCtx.createBiquadFilter();
    hpFilter.type = 'highpass';
    hpFilter.frequency.value = 85;
    hpFilter.Q.value = 0.707;

    // 2500Hz Peaking presence filter to boost intelligibility of human vocal formants
    const presenceFilter = offlineCtx.createBiquadFilter();
    presenceFilter.type = 'peaking';
    presenceFilter.frequency.value = 2500;
    presenceFilter.gain.value = 3.0; // +3 dB presence boost
    presenceFilter.Q.value = 1.0;

    if (numChannels >= 2) {
      const splitter = offlineCtx.createChannelSplitter(numChannels);
      const mid = offlineCtx.createGain();
      mid.gain.value = 0.5;
      src.connect(splitter);
      splitter.connect(mid, 0);
      splitter.connect(mid, 1);
      mid.connect(hpFilter);
    } else {
      src.connect(hpFilter);
    }
    hpFilter.connect(presenceFilter);
    presenceFilter.connect(offlineCtx.destination);
    src.start(0);

    const rendered = await offlineCtx.startRendering();
    signal?.throwIfAborted();
    return { pcm: rendered.getChannelData(0), duration };
  } finally {
    await decodeCtx.close().catch(() => {});
  }
}
