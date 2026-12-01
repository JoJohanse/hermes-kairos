/**
 * Self-echo guard, sidecar side (design doc §6.1.3, third layer).
 *
 * In `turn` mode a delegate directive is injected into a hermes session as a
 * user-role message, and the host re-fires it through `pre_llm_call` as if the
 * user had said it — which the plugin would otherwise couple as real presence
 * (emotion reset, the outreach resolved `engaged`, the directive becoming "the
 * user's last words" for the gate). Every `inject` callback therefore leaves the
 * sidecar carrying an opaque marker, and an inbound `user-message` that quotes a
 * marker issued for the same session is dropped before it reaches the store.
 *
 * The Python lane drops the same echo earlier; this is the sidecar's own
 * defence, so it holds whatever the host does with the text. The clock and the
 * marker source are injectable — no runtime singletons are read here.
 */

import { randomBytes } from 'node:crypto';

/** Opening text of the marker line; the marker id and `]` follow it. */
export const OUTREACH_MARKER_PREFIX = '[kairos-proactive:';

/** How long after issue a marker still identifies an echo of our own directive. */
export const OUTREACH_MARKER_WINDOW_MS = 10 * 60_000;

/** Markers kept per session: one is issued per outreach, so this is many cooldowns' worth. */
export const OUTREACH_MARKER_KEEP_PER_SESSION = 16;

/** Options for {@link OutreachMarkerLog}. */
export interface OutreachMarkerLogOptions {
  /** Injectable clock (ms since epoch). Defaults to `Date.now`. */
  now?: () => number;
  /** Injectable marker source. Defaults to 8 hex characters from `node:crypto`. */
  newMarker?: () => string;
  /** How long a marker is honored. Defaults to {@link OUTREACH_MARKER_WINDOW_MS}. */
  windowMs?: number;
}

/** The marker line that heads a stamped directive. */
export function markerLine(marker: string): string {
  return `${OUTREACH_MARKER_PREFIX}${marker}]`;
}

/** Prepend the marker line to a directive (the first line hermes will echo back). */
export function stampDirective(directive: string, marker: string): string {
  return `${markerLine(marker)}\n${directive}`;
}

/** A marker that cannot break out of its line: anything but `[A-Za-z0-9_.-]` is dropped. */
function sanitizeMarker(marker: string): string {
  return marker.replace(/[^A-Za-z0-9_.-]/g, '');
}

function defaultMarker(): string {
  return randomBytes(4).toString('hex');
}

/** Per-session log of the markers issued for outgoing directives. */
export class OutreachMarkerLog {
  readonly #issued = new Map<string, Array<{ marker: string; issuedAt: number }>>();
  readonly #now: () => number;
  readonly #newMarker: () => string;
  readonly #windowMs: number;

  constructor(options: OutreachMarkerLogOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#newMarker = options.newMarker ?? defaultMarker;
    this.#windowMs = options.windowMs ?? OUTREACH_MARKER_WINDOW_MS;
  }

  /**
   * Issue a fresh marker for a directive about to be sent to `sessionId`, and
   * remember it for the window.
   */
  issue(sessionId: string): string {
    const marker = sanitizeMarker(String(this.#newMarker())) || defaultMarker();
    const now = this.#now();
    const fresh = this.#live(sessionId, now);
    fresh.push({ marker, issuedAt: now });
    // Keep only the newest when a session somehow outruns its own window.
    while (fresh.length > OUTREACH_MARKER_KEEP_PER_SESSION) fresh.shift();
    this.#issued.set(sessionId, fresh);
    return marker;
  }

  /** Whether `text` quotes a marker issued for `sessionId` within the window. */
  contains(sessionId: string, text: string): boolean {
    const now = this.#now();
    return this.#live(sessionId, now).some((entry) => text.includes(markerLine(entry.marker)));
  }

  /** Forget every issued marker (tests, teardown). */
  clear(): void {
    this.#issued.clear();
  }

  /** Entries for `sessionId` that are still inside the window, pruned in place. */
  #live(sessionId: string, now: number): Array<{ marker: string; issuedAt: number }> {
    const issued = (this.#issued.get(sessionId) ?? []).filter((entry) => now - entry.issuedAt <= this.#windowMs);
    if (issued.length === 0) this.#issued.delete(sessionId);
    else this.#issued.set(sessionId, issued);
    return issued;
  }
}
