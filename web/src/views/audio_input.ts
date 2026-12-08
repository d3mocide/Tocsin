import { badge, byIdOptional, el, replaceChildren } from "../dom";
import { AUDIO_STATE_TEXT, audioDetail, audioState, meterFraction, METER_FLOOR_DBFS, toDbfs, type AudioState } from "../input_mode";
import { healthKey, type Store } from "../store";
import { sparkline } from "./health";

const BADGE_KIND: Record<AudioState, string> = { live: "alive", quiet: "rf_only", clipping: "rf_only", silent: "rf_only", dead: "dead" };

function fmtDb(value: number | undefined): string {
  return value === undefined ? "—" : `${value.toFixed(0)} dBFS`;
}

/** Audio-mode replacement for the per-channel RF grid: one radio, so one card with what a sound
 * card can actually tell -- level, peak, clipping and time since audio -- instead of SNR and spectrum. */
export function renderAudioInput(container: HTMLElement, store: Store): void {
  const { services, health, healthHistory } = store.state;
  const detail = audioDetail(services);
  const summary = byIdOptional("rf-health-header-summary");
  if (!detail) {
    if (summary) replaceChildren(summary);
    replaceChildren(container, el("p", { class: "empty", text: "Waiting for the radio input's first report." }));
    return;
  }

  const sample = health.get(healthKey(detail.site, detail.channel));
  const state = audioState(detail, sample?.dead ?? false);
  const text = AUDIO_STATE_TEXT[state];
  // The 1 s health sample moves the meter between the 10 s heartbeats.
  const level = sample ? toDbfs(sample.rms) : detail.rms_dbfs;
  const series = (healthHistory.get(healthKey(detail.site, detail.channel)) ?? []).map(toDbfs);

  if (summary) {
    replaceChildren(summary, el("span", { class: `badge ${state === "live" ? "badge-status-synced" : "badge-status-divergent"}`, text: text.label.toUpperCase() }));
  }

  const meter = el(
    "div",
    { class: "audio-meter", attrs: { role: "meter", "aria-valuemin": String(METER_FLOOR_DBFS), "aria-valuemax": "0", "aria-valuenow": String(Math.round(level ?? METER_FLOOR_DBFS)), "aria-label": "Input level, dBFS" } },
    el("div", { class: `audio-meter-fill audio-${state}`, style: `width:${(meterFraction(level ?? METER_FLOOR_DBFS) * 100).toFixed(1)}%` }),
    detail.peak_dbfs !== undefined ? el("div", { class: "audio-meter-peak", style: `left:${(meterFraction(detail.peak_dbfs) * 100).toFixed(1)}%`, title: `Peak ${fmtDb(detail.peak_dbfs)}` }) : null,
    el("div", { class: "audio-meter-silence", style: `left:${(meterFraction(detail.silence_dbfs) * 100).toFixed(1)}%`, title: `Silence threshold ${fmtDb(detail.silence_dbfs)}` }),
  );

  const stat = (label: string, value: string, tone = "") => el("div", { class: `audio-stat ${tone}`.trim() }, el("span", { class: "audio-stat-label", text: label }), el("span", { class: "audio-stat-value mono", text: value }));
  const clipped = detail.clipped_pct ?? 0;

  replaceChildren(
    container,
    el(
      "div",
      { class: `audio-input ${state === "dead" ? "row-dead" : ""}`.trim() },
      el(
        "div",
        { class: "health-card-head" },
        el("span", { class: "health-dot", attrs: { "aria-hidden": "true" } }),
        el("span", { class: "health-name", text: `${detail.site} · ${detail.channel} · radio line-in` }),
        badge(text.label, BADGE_KIND[state]),
      ),
      meter,
      el("div", { class: "audio-scale" }, el("span", { text: `${METER_FLOOR_DBFS}` }), el("span", { text: "-30" }), el("span", { text: "0 dBFS" })),
      el(
        "div",
        { class: "audio-stats" },
        stat("Level", fmtDb(level)),
        stat("Peak", fmtDb(detail.peak_dbfs)),
        stat("Clipped", `${clipped.toFixed(clipped < 1 ? 2 : 0)} %`, state === "clipping" ? "warn" : ""),
        stat("Last audio", detail.silent_s < 2 ? "now" : `${Math.round(detail.silent_s)} s ago`, state === "dead" || state === "silent" ? "warn" : ""),
      ),
      series.length > 1 ? sparkline(series, state === "dead") : null,
      text.advice ? el("p", { class: `health-summary ${state === "dead" ? "bad" : "warn"}`, text: text.advice }) : null,
      el("div", { class: "audio-source mono", text: detail.source, title: "Sound-card source (SDR_RX_AUDIO_INPUT)" }),
    ),
  );
}
