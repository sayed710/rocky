/** Two recordings make every sound; played faster a tap is lighter, slower it is heavier. */
export type MoveTaps = { move: AudioBuffer; capture: AudioBuffer };
/** King and rook land almost together. */
const CASTLE_GAP = 0.08;
/** The fallen king lands after the mating move, over a deep echo. */
const MATE_DELAY = 0.16;
const BRILLIANT_DELAY = 0.1;
const CHIME = [1318.5, 1661.2, 1975.5, 2637] as const;

/** Schedule one move on any audio context, starting at `at`. */
export function scheduleMove(ctx: BaseAudioContext, taps: MoveTaps, at: number, san: string, grade: string): void {
  const knock = (tap: AudioBuffer, start: number, rate = 1, strength = 1) => {
    const source = ctx.createBufferSource(), gain = ctx.createGain();
    source.buffer = tap;
    source.playbackRate.value = rate;
    gain.gain.value = strength;
    source.connect(gain).connect(ctx.destination);
    source.start(start);
  };
  const bell = (start: number, hz: number, peak: number, length: number) => {
    const osc = ctx.createOscillator(), gain = ctx.createGain();
    osc.frequency.value = hz;
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.linearRampToValueAtTime(peak, start + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + length);
    osc.connect(gain).connect(ctx.destination);
    osc.start(start); osc.stop(start + length);
  };

  const landing = san.includes('x') ? taps.capture : taps.move;
  // A check is the same piece put down harder.
  if (san.endsWith('+')) knock(landing, at, 0.8, 1.5);
  else knock(landing, at);
  if (san.startsWith('O-O')) knock(taps.move, at + CASTLE_GAP);
  if (san.endsWith('#')) {
    knock(taps.move, at + MATE_DELAY, 0.7, 1.4);
    bell(at + MATE_DELAY, 110, 0.3, 1.2);
    bell(at + MATE_DELAY, 220, 0.1, 0.7);
  }
  if (grade === 'brilliant') {
    CHIME.forEach((hz, i) => {
      const start = at + BRILLIANT_DELAY + i * 0.075;
      bell(start, hz, 0.09, 0.5);
      bell(start, hz * 2, 0.02, 0.25);
    });
  }
}

const load = async (ctx: BaseAudioContext, name: 'move' | 'capture') =>
  ctx.decodeAudioData(await (await fetch('/morphy/chess-' + name + '.wav')).arrayBuffer());

/** The saved choice; older visitors made theirs in the review, so its key keeps that name. */
const SOUND_KEY = 'morphy.reviewSound';
/** How long a browser may take to let audio start; without a click or key press it never does. */
const START_WAIT_MS = 300;

/** The one switch and player for move sounds, on until the player turns it off. */
export function moveAudio(win?: Pick<Window, 'localStorage'> | null, changed = () => {}) {
  let on = true;
  try { on = win?.localStorage.getItem(SOUND_KEY) !== 'false'; } catch { /* storage may be blocked */ }
  let context: AudioContext | undefined;
  let taps: Promise<MoveTaps> | undefined;
  let latest = 0;
  const close = (): void => { latest++; void context?.close().catch(() => {}); context = taps = undefined; };
  return {
    get on() { return on; },
    toggle(): void {
      on = !on;
      try { win?.localStorage.setItem(SOUND_KEY, String(on)); } catch { /* this visit only */ }
      if (!on) close();
      changed();
    },
    async play(san: string, grade = ''): Promise<void> {
      if (!on) return;
      const mine = ++latest;
      try {
        const ctx = context ??= new AudioContext();
        taps ??= Promise.all([load(ctx, 'move'), load(ctx, 'capture')]).then(([move, capture]) => ({ move, capture }));
        const ready = await taps;
        if (ctx.state !== 'running') await Promise.race([ctx.resume(), new Promise((done) => { setTimeout(done, START_WAIT_MS); })]);
        // Moves passed while the recordings load, or before audio may start, stay silent instead of landing late together.
        if (mine === latest && ctx.state === 'running') scheduleMove(ctx, ready, ctx.currentTime, san, grade);
      } catch { taps = undefined; /* Audio is optional; the next move tries again. */ }
    },
    close,
  };
}
export type MoveAudio = ReturnType<typeof moveAudio>;
