/** Sounds are synthesised, so there is no file to download. Levels are peak gains before the master. */
const BRILLIANT_DELAY = 0.1;
const CHIME = [1318.5, 1661.2, 1975.5, 2637] as const;

/** Schedule one move on any audio context, starting at `at`. */
export function scheduleMove(ctx: BaseAudioContext, at: number, san: string, grade: string): void {
  const master = ctx.createGain();
  master.gain.value = 0.55;
  master.connect(ctx.destination);
  const envelope = (start: number, peak: number, attack: number, length: number) => {
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.linearRampToValueAtTime(peak, start + attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + length);
    gain.connect(master);
    return gain;
  };
  const tone = (start: number, hz: number, peak: number, attack: number, length: number, fall = 1) => {
    const osc = ctx.createOscillator();
    osc.frequency.setValueAtTime(hz, start);
    osc.frequency.exponentialRampToValueAtTime(hz * fall, start + length);
    osc.connect(envelope(start, peak, attack, length));
    osc.start(start); osc.stop(start + length);
  };
  /** A wooden piece set down on wood: a short dull click over a low, quickly damped body. */
  const knock = (start: number, body: number, strength: number) => {
    const length = 0.035;
    const buffer = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * length), ctx.sampleRate);
    buffer.getChannelData(0).forEach((_, i, data) => { data[i] = Math.random() * 2 - 1; });
    const click = ctx.createBufferSource(), wood = ctx.createBiquadFilter();
    click.buffer = buffer;
    wood.type = 'bandpass'; wood.frequency.value = body * 6; wood.Q.value = 0.9;
    click.connect(wood).connect(envelope(start, strength * 0.9, 0.001, length));
    click.start(start);
    tone(start, body, strength, 0.002, 0.09, 0.7);
    tone(start, body * 2.7, strength * 0.35, 0.001, 0.045, 0.8);
  };

  if (san.startsWith('O-O')) { knock(at, 190, 0.6); knock(at + 0.12, 215, 0.55); }
  else if (san.includes('x')) { knock(at, 260, 0.45); knock(at + 0.045, 165, 0.85); }
  else knock(at, 205, 0.65);
  if (grade === 'brilliant') {
    CHIME.forEach((hz, i) => {
      const start = at + BRILLIANT_DELAY + i * 0.075;
      tone(start, hz, 0.16, 0.006, 0.5);
      tone(start, hz * 2, 0.035, 0.004, 0.25);
    });
  } else if (/[+#]$/.test(san)) tone(at + 0.05, 740, 0.14, 0.008, san.endsWith('#') ? 0.5 : 0.22);
}

export function moveAudio() {
  let context: AudioContext | undefined;
  return {
    play(san: string, grade: string): void {
      try {
        const ctx = context ??= new AudioContext();
        if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
        scheduleMove(ctx, ctx.currentTime, san, grade);
      } catch { /* Audio is optional. */ }
    },
    close(): void { void context?.close().catch(() => {}); context = undefined; },
  };
}
