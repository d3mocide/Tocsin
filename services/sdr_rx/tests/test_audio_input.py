import sys

import numpy as np
import pytest

from sdr_rx import audio_input
from sdr_rx.audio_input import AudioInputPipeline, AudioInputSource, parse_audio_input
from sdr_rx.capture import StreamDead
from sdr_rx.resample import BIN_RATE_HZ
from sdr_rx.ring_buffer import ChannelRingBuffer


class FakePublisher:
    def __init__(self):
        self.calls = []

    def publish(self, topic, site, channel, sample_rate_hz, pcm):
        self.calls.append((topic, site, channel, sample_rate_hz, np.asarray(pcm)))


def _tone(seconds=0.5, hz=1_000.0, amplitude=0.5):
    t = np.arange(int(BIN_RATE_HZ * seconds)) / BIN_RATE_HZ
    return (amplitude * np.sin(2 * np.pi * hz * t)).astype(np.float32)


def test_parse_audio_input():
    cfg = parse_audio_input("HOME:wx1:alsa_input.pci-0000_00_1f.3.analog-stereo")
    assert (cfg.site, cfg.channel, cfg.source) == ("HOME", "WX1", "alsa_input.pci-0000_00_1f.3.analog-stereo")
    assert parse_audio_input("  ") is None
    with pytest.raises(ValueError):
        parse_audio_input("HOME:WX1")
    with pytest.raises(ValueError):
        parse_audio_input("HOME::default")


def test_pipeline_publishes_both_rates_and_fills_the_ring_buffer(tmp_path):
    publisher = FakePublisher()
    ring = ChannelRingBuffer(tmp_path, "WX1", window_seconds=1)
    pipeline = AudioInputPipeline("HOME", "WX1", publisher, ring)
    audio = _tone()
    pipeline.process(audio)

    by_topic = {c[0]: c for c in publisher.calls}
    assert set(by_topic) == {"same", "stt"}
    assert by_topic["same"][1:4] == ("HOME", "WX1", 22050)
    assert by_topic["stt"][1:4] == ("HOME", "WX1", 16000)
    assert abs(by_topic["same"][4].size - audio.size * 22050 / BIN_RATE_HZ) <= 1
    assert abs(by_topic["stt"][4].size - audio.size * 16000 / BIN_RATE_HZ) <= 1
    np.testing.assert_allclose(ring.read_last(audio.size), audio)


def test_pipeline_without_live_feed_publishes_same_only(tmp_path):
    publisher = FakePublisher()
    pipeline = AudioInputPipeline("HOME", "WX1", publisher, ChannelRingBuffer(tmp_path, "WX1", window_seconds=1), live=False)
    pipeline.process(_tone())
    assert {c[0] for c in publisher.calls} == {"same"}


def test_source_reads_f32le_and_reports_end_of_stream():
    samples = _tone(seconds=0.25)
    writer = f"import sys; sys.stdout.buffer.write(bytes.fromhex('{samples.tobytes().hex()}'))"
    source = AudioInputSource([sys.executable, "-c", writer], chunk_samples=1_000)
    got = []
    with pytest.raises(StreamDead):
        while True:
            got.append(source.read_chunk())
    np.testing.assert_array_equal(np.concatenate(got), samples)
    source.stop()


def test_run_forever_reopens_a_dead_source(tmp_path, monkeypatch):
    monkeypatch.setattr(audio_input, "REOPEN_DELAY_S", 0)

    class FlakySource:
        def __init__(self):
            self.reads = 0
            self.reopened = 0

        def read_chunk(self):
            self.reads += 1
            if self.reads == 2:
                raise StreamDead("gone")
            return _tone(seconds=0.1)

        def reopen(self):
            self.reopened += 1

    source = FlakySource()
    publisher = FakePublisher()
    pipeline = AudioInputPipeline("HOME", "WX1", publisher, ChannelRingBuffer(tmp_path, "WX1", window_seconds=1))
    pipeline.run_forever(source, stop=lambda: source.reads >= 4)
    assert source.reopened == 1
    assert sum(1 for c in publisher.calls if c[0] == "same") == 3


class FakeClock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t


def test_level_meter_reports_rms_peak_and_clipping():
    clock = FakeClock()
    meter = audio_input.LevelMeter(clock=clock)
    meter.add(_tone(amplitude=0.5))
    snap = meter.snapshot()
    assert snap["rms_dbfs"] == pytest.approx(-9.0, abs=0.1)
    assert snap["peak_dbfs"] == pytest.approx(-6.0, abs=0.1)
    assert snap["clipped_pct"] == 0
    assert snap["silent_s"] == 0

    meter.add(np.ones(1_000, dtype=np.float32))
    assert meter.snapshot()["clipped_pct"] > 0


def test_level_meter_counts_silence_and_forgets_old_chunks():
    clock = FakeClock()
    meter = audio_input.LevelMeter(window_s=10, clock=clock)
    meter.add(_tone(amplitude=0.5))
    clock.t = 5
    meter.add(np.full(1_000, 1e-4, dtype=np.float32))
    assert meter.snapshot()["silent_s"] == 5
    clock.t = 40
    meter.add(np.full(1_000, 1e-4, dtype=np.float32))
    snap = meter.snapshot()
    assert snap["silent_s"] == 40
    assert snap["rms_dbfs"] == pytest.approx(-80.0, abs=0.1)
    assert snap["clipped_pct"] == 0


def test_pipeline_health_marks_a_silent_input_dead_at_the_audio_threshold(tmp_path):
    from sdr_rx.health import HealthTracker

    health = HealthTracker(rms_threshold=audio_input.silence_rms(), flat_carrier_seconds=30)
    pipeline = AudioInputPipeline("HOME", "WX1", FakePublisher(), ChannelRingBuffer(tmp_path, "WX1", window_seconds=1), health=health)
    hiss = np.full(5_000, 1e-3, dtype=np.float32)  # -60 dBFS: a sound card's own noise, not a radio
    assert health.sample("HOME", "WX1", hiss, now=0.0).dead is False
    assert health.sample("HOME", "WX1", hiss, now=31.0).dead is True
    pipeline.process(_tone())
    assert pipeline.level.snapshot()["silent_s"] == 0
