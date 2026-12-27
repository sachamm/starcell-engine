import { render } from "preact";
import { App } from "./App.js";
import type { SeatClientFactory } from "./client-factory.js";
import { createFixtureSeatSession } from "./fixture-client.js";

export interface MountStarcellAppOptions {
  readonly clientFactory?: SeatClientFactory;
}

/**
 * Default SeatClientFactory for WS-5 (fixture-backed SeatClient<R>).
 * Wave 3 replaces or wraps this seam with live LocalGameHost + dual-side AI
 * without touching App.tsx or any view-model component.
 */
export const defaultSeatClientFactory: SeatClientFactory = (options) =>
  createFixtureSeatSession(options);

export function mountStarcellApp(
  container: HTMLElement,
  options: MountStarcellAppOptions = {},
): void {
  const factory = options.clientFactory ?? defaultSeatClientFactory;
  render(<App clientFactory={factory} />, container);
}

if (typeof document !== "undefined") {
  const root = document.getElementById("app");
  if (root !== null) {
    mountStarcellApp(root);
  }
}
