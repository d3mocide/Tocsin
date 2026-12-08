import type { ServiceRow } from "./types";

/** sdr_rx's input, from its heartbeat: `sdr` (RTL-SDR, seven channels, spectrum) or `audio`
 * (one weather radio's line-out). `null` until a heartbeat with `input` arrives. */
export type InputMode = "sdr" | "audio";

export interface AudioInputDetail {
  site: string;
  channel: string;
  source: string;
  silence_dbfs: number;
  silent_s: number;
  rms_dbfs?: number;
  peak_dbfs?: number;
  clipped_pct?: number;
}

export type AudioState = "live" | "quiet" | "clipping" | "silent" | "dead";

// Matches sdr_rx's HealthTracker: 30 s under the silence level is a dead input.
export const DEAD_AFTER_S = 30;
// Below this the radio is on but turned down far enough to put SAME decode at risk.
export const QUIET_DBFS = -40;
// Any sustained clipping corrupts a SAME header's FSK; 0.1 % allows the odd peak.
export const CLIPPING_PCT = 0.1;
export const METER_FLOOR_DBFS = -60;

function sdrRx(services: ServiceRow[]): ServiceRow | undefined {
  return services.find((row) => row.service === "sdr_rx" && row.status === "up");
}

export function inputMode(services: ServiceRow[]): InputMode | null {
  const input = sdrRx(services)?.detail.input;
  return input === "sdr" || input === "audio" ? input : null;
}

export function audioDetail(services: ServiceRow[]): AudioInputDetail | null {
  const row = sdrRx(services);
  if (row?.detail.input !== "audio") return null;
  const audio = row.detail.audio as Partial<AudioInputDetail> | undefined;
  if (!audio || typeof audio.site !== "string" || typeof audio.silent_s !== "number") return null;
  return audio as AudioInputDetail;
}

export function toDbfs(rms: number): number {
  return rms > 0 ? 20 * Math.log10(rms) : -120;
}

/** Worst problem first: a dead input hides everything else, clipping outranks a low level. */
export function audioState(detail: AudioInputDetail, dead = false): AudioState {
  if (dead || detail.silent_s >= DEAD_AFTER_S) return "dead";
  if (detail.silent_s >= 5) return "silent";
  if ((detail.clipped_pct ?? 0) > CLIPPING_PCT) return "clipping";
  if (detail.rms_dbfs !== undefined && detail.rms_dbfs < QUIET_DBFS) return "quiet";
  return "live";
}

export const AUDIO_STATE_TEXT: Record<AudioState, { label: string; advice: string }> = {
  live: { label: "Live", advice: "" },
  quiet: { label: "Quiet", advice: "Level is low: turn the radio's volume up so a SAME header decodes reliably." },
  clipping: { label: "Clipping", advice: "Audio is clipping: turn the radio's volume down; a clipped SAME header won't decode." },
  silent: { label: "Silent", advice: "No audio for a few seconds." },
  dead: { label: "No audio", advice: "No audio for over 30 s: check the radio's power, station, volume and cable." },
};

/** 0..1 position on a meter from METER_FLOOR_DBFS to 0 dBFS. */
export function meterFraction(dbfsValue: number): number {
  return Math.min(1, Math.max(0, (dbfsValue - METER_FLOOR_DBFS) / -METER_FLOOR_DBFS));
}
