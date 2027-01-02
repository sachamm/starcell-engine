/**
 * Zero-dependency Web Audio API procedural soundscape for Starcell Engine UI.
 * Silently no-ops when AudioContext is unavailable or blocked before user interaction.
 */

export type AudioCue =
  | "click"
  | "select"
  | "confirm"
  | "phase"
  | "roll"
  | "alert"
  | "rebellion"
  | "victory"
  | "defeat";

export const scores = {
  "First Light": new URL("../media/first-light.mp3", import.meta.url).href,
  "Outer Patrol": new URL("../media/outer-patrol.mp3", import.meta.url).href,
  "Night Signal": new URL("../media/night-signal.mp3", import.meta.url).href,
};
type Track = keyof typeof scores;

export function sceneForPhase(phase: string | undefined, current: Track): Track {
  switch (phase) {
    case "mission": case "missions": case "search":
    case "active_missions": case "opposing_search": case "active_search":
      return "Night Signal";
    case "movement": case "reaction": case "military_combat":
    case "interplanetary_movement": case "orbital_interception": case "stationary_interception":
    case "space_combat": case "landing_and_surface_combat": case "surface_movement_and_landings":
    case "character_movement": case "active_movement":
      return "Outer Patrol";
    case "interphase": case "turn_start_heal": case "turn_end_heal": case "active_healing":
    case "end_of_player_turn": case "mid_turn_checkpoint": case "end_of_turn_checkpoint":
    case "control_checkpoint_recheck": case "control_checkpoint_cleanup":
      return current;
    default:
      return "First Light";
  }
}

export interface AudioPrefs {
  readonly score: Track | "Adaptive";
  readonly musicVolume: number;
  readonly muted: boolean;
  readonly volume: number; // 0..1
}

const AUDIO_PREFS_KEY = "starcell_audio_prefs_v1";
const defaultAudio: AudioPrefs = { muted: false, volume: 0.35, musicVolume: 0.35, score: "Adaptive" };

function loadAudioPrefs(): AudioPrefs {
  if (typeof window === "undefined") {
    return defaultAudio;
  }
  try {
    const raw = window.localStorage.getItem(AUDIO_PREFS_KEY);
    if (raw === null) return defaultAudio;
    const parsed = JSON.parse(raw) as Partial<AudioPrefs>;
    return {
      muted: parsed.muted === true,
      score: parsed.score && Object.hasOwn(scores, parsed.score) ? parsed.score : "Adaptive",
      musicVolume: typeof parsed.musicVolume === "number" && Number.isFinite(parsed.musicVolume)
        ? Math.max(0, Math.min(1, parsed.musicVolume)) : 0.35,
      volume:
        typeof parsed.volume === "number" && Number.isFinite(parsed.volume)
          ? Math.max(0, Math.min(1, parsed.volume))
          : 0.35,
    };
  } catch {
    return defaultAudio;
  }
}

function saveAudioPrefs(prefs: AudioPrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(AUDIO_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage errors for optional audio preferences
  }
}

class ProceduralUiAudio {
  #ctx: AudioContext | null = null;
  #prefs: AudioPrefs = loadAudioPrefs();

  #scene: Track = "First Light";
  #playing: Track | null = null;
  #tracks = new Map<Track, HTMLAudioElement>();
  #fade = 0;
  #started = false;

  listenForPlayback() {
    const start = () => {
      this.#started = true;
      this.#syncMusic();
    };
    const visibility = () => this.#syncMusic();
    const unload = () => {
      this.#started = false;
      this.#silence();
      for (const track of this.#tracks.values()) {
        track.removeAttribute("src");
        track.load();
      }
      this.#tracks.clear();
    };
    window.addEventListener("click", start);
    window.addEventListener("keydown", start);
    window.addEventListener("pagehide", unload);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("click", start);
      window.removeEventListener("keydown", start);
      window.removeEventListener("pagehide", unload);
      document.removeEventListener("visibilitychange", visibility);
      this.#started = false;
      this.#silence();
    };
  }

  #silence() {
    this.#playing = null;
    if (this.#fade) cancelAnimationFrame(this.#fade);
    this.#fade = 0;
    for (const track of this.#tracks.values()) {
      track.pause();
      track.volume = 0;
    }
  }

  setScene(phase?: string) {
    const scene = sceneForPhase(phase, this.#scene);
    if (this.#scene === scene) return;
    this.#scene = scene;
    this.#syncMusic();
  }

  setScore(score: AudioPrefs["score"]) {
    this.#prefs = { ...this.#prefs, score };
    saveAudioPrefs(this.#prefs);
    this.#syncMusic();
    return this.#prefs;
  }

  #syncMusic() {
    const { musicVolume, volume, muted } = this.#prefs;
    if (!this.#started || document.hidden || muted || !volume || !musicVolume) {
      this.#silence();
      return;
    }
    const selected = this.#prefs.score === "Adaptive" ? this.#scene : this.#prefs.score;
    let score = this.#tracks.get(selected);
    if (!score) {
      score = new Audio();
      if (!score.canPlayType("audio/mpeg")) return;
      score.preload = "metadata";
      score.loop = true;
      score.volume = 0;
      score.src = scores[selected];
      this.#tracks.set(selected, score);
    }
    if (score.paused) void score.play().catch(() => undefined);
    if (this.#playing === selected) {
      if (!this.#fade) score.volume = volume * musicVolume;
      return;
    }
    if (this.#fade) cancelAnimationFrame(this.#fade);
    this.#fade = 0;
    const previous = this.#playing;
    this.#playing = selected;
    if (!previous) {
      score.volume = volume * musicVolume;
      return;
    }
    // Snapshot every active voice so another order may interrupt the blend.
    const from = Array.from(this.#tracks.values(), track => ({ track, level: track.volume }));
    const start = performance.now();
    const blend = (now: number) => {
      const fraction = Math.max(0, Math.min(1, (now - start) / 2100));
      const gain = this.#prefs.volume * this.#prefs.musicVolume;
      for (const { track, level } of from) {
        const target = track === score ? gain : 0;
        track.volume = Math.sqrt(level ** 2 * (1 - fraction) + target ** 2 * fraction);
        if (fraction === 1 && track !== score) track.pause();
      }
      this.#fade = fraction < 1 ? requestAnimationFrame(blend) : 0;
    };
    this.#fade = requestAnimationFrame(blend);
  }

  setMusicVolume(musicVolume: number): AudioPrefs {
    this.#prefs = { ...this.#prefs, musicVolume: Math.max(0, Math.min(1, musicVolume)) };
    saveAudioPrefs(this.#prefs);
    this.#syncMusic();
    return this.#prefs;
  }

  getPrefs(): AudioPrefs {
    return this.#prefs;
  }

  setMuted(muted: boolean): AudioPrefs {
    this.#prefs = { ...this.#prefs, muted };
    saveAudioPrefs(this.#prefs);
    this.#syncMusic();
    return this.#prefs;
  }

  setVolume(volume: number): AudioPrefs {
    this.#prefs = { ...this.#prefs, volume: Math.max(0, Math.min(1, volume)) };
    saveAudioPrefs(this.#prefs);
    this.#syncMusic();
    return this.#prefs;
  }

  #ensureContext(): AudioContext | null {
    if (typeof window === "undefined") return null;
    if (this.#ctx !== null) {
      if (this.#ctx.state === "suspended") {
        void this.#ctx.resume().catch(() => undefined);
      }
      return this.#ctx;
    }
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (Ctor === undefined) return null;
    try {
      this.#ctx = new Ctor();
      return this.#ctx;
    } catch {
      return null;
    }
  }

  #tone(
    ctx: AudioContext,
    freq: number,
    startOffset: number,
    duration: number,
    type: OscillatorType,
    gainPeak: number,
  ): void {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const t0 = ctx.currentTime + startOffset;
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, gainPeak * this.#prefs.volume), t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  }

  play(cue: AudioCue): void {
    if (this.#prefs.muted || this.#prefs.volume <= 0) {
      return;
    }
    const ctx = this.#ensureContext();
    if (ctx === null) {
      return;
    }
    try {
      switch (cue) {
        case "click":
          this.#tone(ctx, 520, 0, 0.045, "triangle", 0.14);
          break;
        case "select":
          this.#tone(ctx, 640, 0, 0.055, "sine", 0.15);
          break;
        case "confirm":
          this.#tone(ctx, 440, 0, 0.08, "triangle", 0.18);
          this.#tone(ctx, 660, 0.055, 0.12, "triangle", 0.18);
          break;
        case "phase":
          this.#tone(ctx, 330, 0, 0.12, "sine", 0.16);
          this.#tone(ctx, 495, 0.08, 0.16, "sine", 0.14);
          break;
        case "roll":
          this.#tone(ctx, 290, 0, 0.045, "square", 0.08);
          this.#tone(ctx, 390, 0.05, 0.045, "square", 0.08);
          this.#tone(ctx, 470, 0.1, 0.07, "triangle", 0.12);
          break;
        case "alert":
          this.#tone(ctx, 620, 0, 0.09, "sawtooth", 0.12);
          this.#tone(ctx, 480, 0.1, 0.13, "sawtooth", 0.12);
          break;
        case "rebellion":
          this.#tone(ctx, 220, 0, 0.18, "sawtooth", 0.16);
          this.#tone(ctx, 330, 0.12, 0.22, "triangle", 0.18);
          this.#tone(ctx, 440, 0.24, 0.28, "triangle", 0.2);
          break;
        case "victory":
          this.#tone(ctx, 392, 0, 0.18, "triangle", 0.2);
          this.#tone(ctx, 494, 0.14, 0.18, "triangle", 0.2);
          this.#tone(ctx, 587, 0.28, 0.24, "triangle", 0.22);
          this.#tone(ctx, 784, 0.42, 0.42, "sine", 0.24);
          break;
        case "defeat":
          this.#tone(ctx, 330, 0, 0.22, "triangle", 0.18);
          this.#tone(ctx, 277, 0.18, 0.24, "triangle", 0.18);
          this.#tone(ctx, 220, 0.36, 0.42, "sine", 0.2);
          break;
      }
    } catch {
      // Never allow audio failures to impact gameplay
    }
  }
}

export const uiAudio = new ProceduralUiAudio();
