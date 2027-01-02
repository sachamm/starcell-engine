import { readPreferences, writePreferences, type AnnouncementVerbosity } from "../preferences.js";
import { ShortcutRows, type UpdateShortcut } from "./ShortcutRow.js";
import { useRef, useState, useEffect } from "preact/hooks";
import { PLAYBACK_SPEEDS, type PlaybackSpeed } from "../../view-model/playback.js";
import { scores, type AudioPrefs } from "../audio.js";
import type { ShortcutMap } from "./HelpDialog.js";
import { useModalFocusTrap } from "./useModalFocusTrap.js";

export interface SettingsModalProps {
  readonly reducedMotion?: boolean;
  readonly announcementVerbosity?: AnnouncementVerbosity;
  readonly onToggleReducedMotion?: (enabled: boolean) => void;
  readonly onChangeAnnouncementVerbosity?: (value: AnnouncementVerbosity) => void;
  readonly open: boolean;
  readonly audioPrefs: AudioPrefs;
  readonly playbackSpeed: PlaybackSpeed;
  readonly tooltipsEnabled: boolean;
  readonly shortcutsEnabled: boolean;
  readonly shortcuts: ShortcutMap;
  readonly illustrated: boolean;
  readonly onChangeArtwork: (enabled: boolean) => void;
  readonly onChangeScore: (score: AudioPrefs["score"]) => void;
  readonly onChangeMusic: (volume: number) => void;
  readonly onChangeAudioMuted: (muted: boolean) => void;
  readonly onChangeAudioVolume: (volume: number) => void;
  readonly onChangePlaybackSpeed: (speed: PlaybackSpeed) => void;
  readonly onToggleTooltips: (enabled: boolean) => void;
  readonly onToggleShortcutsEnabled: (enabled: boolean) => void;
  readonly onUpdateShortcut: UpdateShortcut;
  readonly onClose: () => void;
}

export function SettingsModal({
  open, reducedMotion, announcementVerbosity, onToggleReducedMotion, onChangeAnnouncementVerbosity,
  audioPrefs,
  playbackSpeed,
  tooltipsEnabled,
  shortcutsEnabled,
  shortcuts,
  illustrated,
  onChangeArtwork,
  onChangeScore,
  onChangeMusic,
  onChangeAudioMuted,
  onChangeAudioVolume,
  onChangePlaybackSpeed,
  onToggleTooltips,
  onToggleShortcutsEnabled,
  onUpdateShortcut,
  onClose,
}: SettingsModalProps) {
  const [local, setLocal] = useState(readPreferences);
  const motion = reducedMotion ?? local.reducedMotion;
  useEffect(() => {
    document.documentElement.dataset["reducedMotion"] = String(motion);
  }, [motion]);
  const modalRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(open, modalRef, onClose, null, null);

  if (!open) {
    return null;
  }

  return (
    <div
      class="sp-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={modalRef}
        class="sp-modal sp-preferences"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sp-settings-title"
        data-testid="settings-modal"
      >
        <header style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <h2 id="sp-settings-title" style="margin:0;font-size:17px;">
            Settings &amp; Accessibility
          </h2>
          <button type="button" onClick={onClose}>
            Close
          </button>
        </header>

        <section class="sp-section">
          <h4>Audio</h4>
          <label>
            Soundtrack
            <select aria-label="Soundtrack" value={audioPrefs.score}
              onChange={e => onChangeScore(e.currentTarget.value as AudioPrefs["score"])}>
              <option value="Adaptive">Follow the action</option>
              {Object.keys(scores).map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <label style="display:flex;align-items:center;gap:8px;min-height:36px;cursor:pointer;">
            <input
              type="checkbox"
              checked={audioPrefs.muted}
              onChange={(e) => onChangeAudioMuted((e.currentTarget as HTMLInputElement).checked)}
            />
            <span>Mute all audio</span>
          </label>
          <label style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
            <span>Master Volume ({Math.round(audioPrefs.volume * 100)}%)</span>
            <input
              type="range"
              min="0"
              max="1"
              step="0.05"
              value={audioPrefs.volume}
              aria-label="Master Volume"
              onInput={(e) =>
                onChangeAudioVolume(Number.parseFloat((e.currentTarget as HTMLInputElement).value))
              }
            />
          </label>
          <label style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
            <span>Music ({Math.round(audioPrefs.musicVolume * 100)}%)</span>
            <input aria-label="Music Volume" type="range" min="0" max="1" step="0.05"
              value={audioPrefs.musicVolume} onInput={e => onChangeMusic(e.currentTarget.valueAsNumber)} />
          </label>
        </section>

        <section class="sp-section">
          <h4>Presentation</h4>
          <label>
            <input type="checkbox" checked={illustrated} onChange={e => onChangeArtwork(e.currentTarget.checked)} />
            Illustrated portraits and briefings
          </label>
          <label style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
            <span>Playback Speed</span>
            <select
              value={playbackSpeed}
              aria-label="Default Playback Speed"
              onChange={(e) =>
                onChangePlaybackSpeed((e.currentTarget as HTMLSelectElement).value as PlaybackSpeed)
              }
            >
              {PLAYBACK_SPEEDS.map((spd) => (
                <option key={spd} value={spd}>
                  {spd}
                </option>
              ))}
            </select>
          </label>
          <label style="display:flex;align-items:center;gap:8px;min-height:36px;cursor:pointer;">
            <input
              type="checkbox"
              checked={tooltipsEnabled}
              onChange={(e) => onToggleTooltips((e.currentTarget as HTMLInputElement).checked)}
            />
            <span>Show detailed hover &amp; focus rule tooltips</span>
          </label>
        </section>

        <section class="sp-section">
          <h4>Accessibility</h4>
          <label>
            <input type="checkbox" checked={motion} onChange={e => {
              const enabled = e.currentTarget.checked;
              const next = { ...readPreferences(), reducedMotion: enabled };
              setLocal(next);
              writePreferences(next);
              onToggleReducedMotion?.(enabled);
            }} />
            Reduce motion
          </label>
          <label>Announcement verbosity
            <select value={announcementVerbosity ?? local.announcementVerbosity} onChange={e => {
              const value = e.currentTarget.value as AnnouncementVerbosity;
              const next = { ...readPreferences(), announcementVerbosity: value };
              setLocal(next);
              writePreferences(next);
              onChangeAnnouncementVerbosity?.(value);
            }}>
              <option value="detailed">Detailed</option>
              <option value="standard">Standard</option>
              <option value="essential">Essential</option>
            </select>
          </label>
        </section>

        <section class="sp-section">
          <h4>Keyboard Shortcuts</h4>
          <p class="sp-muted">Select a key and type its replacement. Reusing a key swaps the two commands.</p>
          <label style="display:flex;align-items:center;gap:8px;min-height:36px;cursor:pointer;">
            <input
              type="checkbox"
              checked={shortcutsEnabled}
              onChange={(e) => onToggleShortcutsEnabled((e.currentTarget as HTMLInputElement).checked)}
            />
            <span>Enable single-key shortcuts</span>
          </label>
          <ShortcutRows shortcuts={shortcuts} update={onUpdateShortcut} />
        </section>
      </div>
    </div>
  );
}
