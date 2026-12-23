import { withKey } from "../api";
import { badge, el, reconcile, replaceChildren } from "../dom";
import type { Store } from "../store";
import type { StreamRow } from "../types";

/**
 * Live audio. The Icecast mounts `live_audio` pushes have always worked --
 * `http://host:8000/home-WX1.ogg` plays in VLC today -- but nothing in the
 * UI ever mentioned them, so they were discoverable only by reading
 * `live_audio/feeder.py`.
 *
 * Playback goes directly to Icecast rather than through `api`: an
 * `<audio>` element streams cross-origin without CORS, and proxying
 * continuous audio would pin an API connection open per listener for no
 * benefit. `icecast:8000` only resolves inside the compose network, so
 * the browser-facing base URL comes from `/system` when configured and
 * otherwise falls back to this page's own hostname on the Icecast port.
 *
 * Why this is a view object rather than a render function: the panel
 * repaints on every `/streams` poll (15s, and the listener count changes
 * on that tick precisely *because* someone started listening), and a
 * repaint that rebuilt the list detached the playing `<audio>` element --
 * which the HTML spec requires the browser to pause. Listening therefore
 * ended a few seconds after it began, every time. Each mount's `<li>` and
 * its player are created once and kept; a repaint patches the header
 * around them and never touches `src`, since assigning `src` reloads the
 * media element even when the value is unchanged.
 *
 * One caveat is inherent to the format, not this code: `live_audio`
 * encodes Ogg/Vorbis (see `build_ffmpeg_command`), which Safari and iOS
 * do not decode. Those browsers get the direct link rather than a player
 * that would silently fail.
 */

const OGG_UNSUPPORTED_NOTE = "Ogg/Vorbis — your browser may not play this inline; the link opens it directly.";

function canPlayOgg(): boolean {
  return document.createElement("audio").canPlayType('audio/ogg; codecs="vorbis"') !== "";
}

/** The mount URLs `api` returns are built from the *server's* view of
 * Icecast, which is `icecast:8000` inside compose -- unreachable from the
 * browser. Rewrite onto the page's own host unless an explicit public URL
 * is configured. */
function playbackUrl(row: StreamRow, publicBase: string | null, icecastPort: number | null): string {
  if (publicBase) return `${publicBase}${row.mount}`;
  const port = icecastPort ?? 8000;
  return `${window.location.protocol}//${window.location.hostname}:${port}${row.mount}`;
}

/** The long-lived nodes of one mount's row. */
interface Row {
  node: HTMLElement;
  header: HTMLElement;
  audio: HTMLAudioElement | null;
  link: HTMLAnchorElement;
  url: string;
  last: StreamRow;
  lastSeen: number;
  stop: () => void;
}

// A mount vanishes from /streams while sdr-rx restarts; keep its player (shown off air) this long so a
// reconnecting listener is not cut off by the element being detached, which the browser treats as a pause.
const MISSING_GRACE_MS = 120_000;

export class StreamsView {
  private readonly container: HTMLElement;
  private readonly store: Store;
  private readonly rows = new Map<string, Row>();
  private readonly list = el("ul", { class: "stream-list" });
  private readonly oggPlayable = canPlayOgg();

  constructor(container: HTMLElement, store: Store) {
    this.container = container;
    this.store = store;
  }

  render(): void {
    const { streams, system, errors } = this.store.state;
    const error = errors.get("streams");
    const nodes: HTMLElement[] = [];

    if (error) {
      nodes.push(el("p", { class: "panel-error", text: `Streams unavailable — ${error}` }));
    }

    if (!streams) {
      this.rows.clear();
      if (!error) nodes.push(el("p", { class: "empty", text: "Loading streams…" }));
      replaceChildren(this.container, ...nodes);
      return;
    }

    // A failed poll says the API didn't answer, not that the mounts went
    // away: the banner goes above the last known list rather than
    // replacing it, so one bad request doesn't cut off a listener.
    if (!streams.icecast_reachable) {
      nodes.push(
        el("p", {
          class: "panel-error",
          text: "Icecast is not reachable from the API — streams below are what live-audio believes it is sending.",
        }),
      );
    }

    const inGrace = [...this.rows.values()].some((entry) => Date.now() - entry.lastSeen < MISSING_GRACE_MS);
    if (streams.streams.length === 0 && !inGrace) {
      for (const entry of this.rows.values()) entry.stop();
      this.rows.clear();
      nodes.push(
        el("p", {
          class: "empty",
          text: streams.icecast_reachable
            ? "No streams running. live-audio creates a mount the first time audio arrives on a channel."
            : "No streams known.",
        }),
      );
      replaceChildren(this.container, ...nodes);
      return;
    }

    if (!this.oggPlayable) nodes.push(el("p", { class: "note", text: OGG_UNSUPPORTED_NOTE }));

    const publicBase = system?.icecast_public_url ?? null;
    const icecastPort = system?.icecast_port ?? null;
    // A same-origin mount goes through this server's /stream proxy, which wants the API key when one is set;
    // a direct Icecast URL is not ours to sign.
    const visible = streams.streams.map((row) => {
      const url = playbackUrl(row, publicBase, icecastPort);
      return this.rowFor(row, url.startsWith("/") ? withKey(url) : url);
    });
    const now = Date.now();
    for (const [mount, entry] of [...this.rows]) {
      if (streams.streams.some((row) => row.mount === mount)) continue;
      if (now - entry.lastSeen < MISSING_GRACE_MS) {
        visible.push(this.rowFor({ ...entry.last, on_air: false }, entry.url, false));
      } else {
        entry.stop();
        this.rows.delete(mount);
      }
    }
    reconcile(this.list, visible);

    nodes.push(this.list);
    reconcile(this.container, nodes);
  }

  private rowFor(row: StreamRow, url: string, seen = true): HTMLElement {
    let entry = this.rows.get(row.mount);
    if (!entry) {
      entry = createRow(row, url, this.oggPlayable);
      this.rows.set(row.mount, entry);
    }
    if (seen) {
      entry.last = row;
      entry.lastSeen = Date.now();
    }

    entry.node.className = row.on_air ? "stream on-air" : "stream off-air";
    replaceChildren(entry.header, ...headerParts(row, isPlaying(entry.audio)));
    if (url !== entry.url) {
      entry.url = url;
      entry.link.href = url;
      // Only on an actual change: assigning `src` reloads the element,
      // which would stop playback on every repaint again.
      if (entry.audio) entry.audio.src = url;
    }
    return entry.node;
  }
}

function createRow(row: StreamRow, url: string, oggPlayable: boolean): Row {
  const header = el("div", { class: "stream-header" });
  const audio = oggPlayable
    ? (el("audio", { class: "stream-audio", attrs: { controls: "", preload: "none", src: url } }) as HTMLAudioElement)
    : null;
  const link = el("a", { class: "stream-link", text: row.mount, attrs: { href: url, rel: "noreferrer" } });

  const node = el("li", {}, header, audio, link);
  const entry: Row = { node, header, audio, link, url, last: row, lastSeen: Date.now(), stop: () => {} };
  if (audio) {
    audio.volume = 0.5;
    const setEq = () => header.querySelector(".stream-equalizer")?.classList.toggle("eq-active", isPlaying(audio));
    for (const name of ["play", "playing", "pause", "ended", "error"]) audio.addEventListener(name, setEq);
    entry.stop = keepListening(audio, () => entry.url);
  }
  return entry;
}

function isPlaying(audio: HTMLAudioElement | null): boolean {
  return !!audio && !audio.paused && !audio.ended && !audio.error;
}

const RECONNECT_MIN_MS = 2_000;
const RECONNECT_MAX_MS = 30_000;
const STALL_MS = 20_000;

/** A live mount drops whenever sdr-rx or live-audio restarts, and the element then just stops; while the
 * listener hasn't pressed pause, reconnect with backoff, and also when playback silently stops advancing. */
function keepListening(audio: HTMLAudioElement, currentUrl: () => string): () => void {
  let wanted = false;
  let delay = RECONNECT_MIN_MS;
  let timer: number | undefined;
  let lastTime = 0;
  let lastAdvance = Date.now();

  const reconnect = () => {
    if (!wanted || timer !== undefined) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      if (!wanted) return;
      audio.src = currentUrl();
      void audio.play().catch(() => reconnect());
      delay = Math.min(delay * 2, RECONNECT_MAX_MS);
    }, delay);
  };

  audio.addEventListener("play", () => {
    wanted = true;
    lastAdvance = Date.now();
  });
  audio.addEventListener("playing", () => {
    delay = RECONNECT_MIN_MS;
  });
  // A pause the browser fires because the stream ended or failed is not the listener's choice.
  audio.addEventListener("pause", () => {
    if (!audio.ended && !audio.error) wanted = false;
  });
  audio.addEventListener("ended", reconnect);
  audio.addEventListener("error", reconnect);
  audio.addEventListener("timeupdate", () => {
    if (audio.currentTime !== lastTime) {
      lastTime = audio.currentTime;
      lastAdvance = Date.now();
    }
  });
  const watchdog = window.setInterval(() => {
    if (wanted && !audio.paused && Date.now() - lastAdvance > STALL_MS) {
      lastAdvance = Date.now();
      reconnect();
    }
  }, 5_000);
  return () => {
    wanted = false;
    window.clearInterval(watchdog);
    if (timer !== undefined) window.clearTimeout(timer);
  };
}

function headerParts(row: StreamRow, playing: boolean): (HTMLElement | null)[] {
  const label = row.site && row.channel ? `${row.site} · ${row.channel}` : row.mount;
  const equalizer = equalizerVisualizer();
  // The header is rebuilt on every poll; carry the playing state over or the bars freeze mid-stream.
  equalizer.classList.toggle("eq-active", playing);
  return [
    el("span", { class: "stream-name", text: label }),
    equalizer,
    row.on_air ? badge("on air", "alive") : badge("off air", "dead"),
    row.feeder_alive === false ? badge("feeder dead", "dead") : null,
    typeof row.listeners === "number"
      ? el("span", { class: "stream-listeners", text: `${row.listeners} listening` })
      : null,
  ];
}

function equalizerVisualizer(): HTMLElement {
  return el(
    "div",
    { class: "stream-equalizer" },
    el("span", { class: "eq-bar eq-bar-1" }),
    el("span", { class: "eq-bar eq-bar-2" }),
    el("span", { class: "eq-bar eq-bar-3" }),
    el("span", { class: "eq-bar eq-bar-4" })
  );
}

