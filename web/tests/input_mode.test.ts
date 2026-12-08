import { strict as assert } from "node:assert";
import { test } from "node:test";
import { audioDetail, audioState, inputMode, meterFraction, toDbfs, type AudioInputDetail } from "../src/input_mode.ts";
import type { ServiceRow } from "../src/types.ts";

function sdrRx(detail: Record<string, unknown>, status: ServiceRow["status"] = "up"): ServiceRow {
  return { service: "sdr_rx", status, expected: true, updated_at: null, age_seconds: 1, detail };
}

const live: AudioInputDetail = {
  site: "HOME", channel: "WX1", source: "default", silence_dbfs: -50, silent_s: 0, rms_dbfs: -18, peak_dbfs: -6, clipped_pct: 0,
};

test("mode comes from sdr_rx's heartbeat, and only while it is up", () => {
  assert.equal(inputMode([sdrRx({ input: "audio" })]), "audio");
  assert.equal(inputMode([sdrRx({ input: "sdr" })]), "sdr");
  assert.equal(inputMode([sdrRx({})]), null);
  assert.equal(inputMode([sdrRx({ input: "audio" }, "down")]), null);
  assert.equal(inputMode([]), null);
});

test("audio detail is read only in audio mode and only when well formed", () => {
  assert.deepEqual(audioDetail([sdrRx({ input: "audio", audio: live })]), live);
  assert.equal(audioDetail([sdrRx({ input: "sdr", audio: live })]), null);
  assert.equal(audioDetail([sdrRx({ input: "audio", audio: { site: "HOME" } })]), null);
});

test("the worst problem wins", () => {
  assert.equal(audioState(live), "live");
  assert.equal(audioState({ ...live, rms_dbfs: -45 }), "quiet");
  assert.equal(audioState({ ...live, rms_dbfs: -45, clipped_pct: 2 }), "clipping");
  assert.equal(audioState({ ...live, silent_s: 6, clipped_pct: 2 }), "silent");
  assert.equal(audioState({ ...live, silent_s: 31 }), "dead");
  assert.equal(audioState(live, true), "dead");
});

test("dBFS and meter scale", () => {
  assert.equal(toDbfs(1), 0);
  assert.ok(Math.abs(toDbfs(0.1) + 20) < 1e-9);
  assert.equal(toDbfs(0), -120);
  assert.equal(meterFraction(0), 1);
  assert.equal(meterFraction(-30), 0.5);
  assert.equal(meterFraction(-90), 0);
});
