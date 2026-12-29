import { useRef } from "preact/hooks";
import { PLAYBACK_SPEEDS, type PlaybackSpeed } from "../../view-model/playback.js";
import { scores, type AudioPrefs } from "../audio.js";
import type { ShortcutMap } from "./HelpDialog.js";
import { useModalFocusTrap } from "./useModalFocusTrap.js";

export interface SettingsModalProps {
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
  readonly onUpdateShortcut: (key: keyof ShortcutMap, val: string) => void;
  readonly onClose: () => void;
}

export function SettingsModal({
  open,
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
          {(
            [
              ["toggleView", "Toggle Map / List View"],
              ["openDecision", "Open Decision Drawer"],
              ["undo", "Undo Last Reversible Step"],
              ["skipPlayback", "Skip Remaining Playback Beats"],
              ["openHelp", "Open Help & Codex"],
            ] as const
          ).map(([id, label]) => (
            <label
              key={id}
              style="display:flex;justify-content:space-between;align-items:center;gap:8px;"
            >
              <span>{label}</span>
              <input
                type="text"
                onFocus={e => e.currentTarget.select()}
                maxLength={1}
                style="width:52px;text-align:center;"
                aria-label={`${label} shortcut`}
                value={shortcuts[id]}
                onInput={(e) => {
                  const val = (e.currentTarget as HTMLInputElement).value.trim().slice(0, 1);
                  if (val.length === 1) {
                    onUpdateShortcut(id, val.toLowerCase());
                  }
                }}
              />
            </label>
          ))}
        </section>
      </div>
    </div>
  );
}
