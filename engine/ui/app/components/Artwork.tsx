import { createContext } from "preact";
import { useContext } from "preact/hooks";
import type { CampaignPack } from "../../../core/campaign.js";

const sheets = {
  insurgent: { columns: 5, url: new URL("../../media/insurgent-crew.webp", import.meta.url).href },
  hegemony: { columns: 4, url: new URL("../../media/hegemony-crew.webp", import.meta.url).href },
};
type Cell = { url: string; columns: number; index: number };
export const Artwork = createContext<ReadonlyMap<string, Cell> | null>(null);

// Allocate from the complete, public campaign catalog. Filtering or revealing
// the board must never reassign portraits, even across different scenarios.
export function castPortraits(campaign: CampaignPack, assets: Readonly<Record<string, string>>) {
  const portraits = new Map<string, Cell>();
  const count = { insurgent: 0, hegemony: 0 };
  for (const character of campaign.characters) {
    const index = count[character.role]++;
    const sheet = sheets[character.role];
    const portrait = character.assetRefs?.portrait;
    const url = portrait && assets[portrait];
    if (url && index < sheet.columns * 4 && !portraits.has(url)) {
      portraits.set(url, { ...sheet, index });
    }
  }
  return portraits;
}

export function Portrait({ src, size, alt = "", class: cls = "" }: {
  src: string;
  size: number;
  alt?: string;
  class?: string;
}) {
  const cell = useContext(Artwork)?.get(src);
  if (!cell) return <img src={src} alt={alt} width={size} height={size} class={cls} draggable={false} />;
  const { index, columns, url } = cell;
  return (
    <span class={`sp-painted-face ${cls}`.trim()} role={alt ? "img" : undefined}
      aria-label={alt || undefined} aria-hidden={!alt}
      style={{
        width: `${size}px`,
        height: `${size}px`,
        backgroundImage: `url("${url}")`,
        backgroundSize: `${columns * 100}% 400%`,
        backgroundPosition: `${100 * (index % columns) / (columns - 1)}% ${100 * Math.floor(index / columns) / 3}%`,
      }} />
  );
}

export function ScenarioArt({ tutorial, original, banner = false }: {
  tutorial: boolean;
  original: string | undefined;
  banner?: boolean;
}) {
  const illustrated = useContext(Artwork) !== null;
  const cls = banner ? "sp-briefing-banner" : "sp-scenario-thumb";
  if (!illustrated && original) return <img src={original} alt="" class={cls} />;
  return <div class={`${cls} sp-panorama`} data-scene={tutorial ? "harbor" : "approach"} aria-hidden="true" />;
}
