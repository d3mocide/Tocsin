"""Sound-card input: a receiver's demodulated audio instead of an RTL-SDR.

A weather radio's line-out is already the audio one channelizer bin would
produce, so it enters the pipeline after the discriminator: resampled to
`BIN_RATE_HZ` by ffmpeg, then the same ring buffer, health signal and both
ZMQ topics as `DevicePipeline`. No squelch on the live feed -- the radio
squelches its own audio, and `Squelch` keys on FM discriminator noise a
line-out doesn't carry.
"""

from __future__ import annotations

import subprocess
import sys
import time
from dataclasses import dataclass
from typing import Callable

import numpy as np

from .audio_conditioning import VoiceBandFilter
from .bus import TOPIC_SAME, TOPIC_STT
from .capture import StreamDead
from .health import HealthTracker
from .pipeline import ChannelPublisher
from .resample import BIN_RATE_HZ, to_multimon_rate, to_s16le, to_stt_rate
from .ring_buffer import ChannelRingBuffer

CHUNK_SAMPLES = BIN_RATE_HZ // 10
# A dead audio server makes ffmpeg exit at once; don't respawn it in a tight loop.
REOPEN_DELAY_S = 2.0


@dataclass(frozen=True)
class AudioInputConfig:
    site: str
    channel: str
    source: str


def parse_audio_input(spec: str) -> AudioInputConfig | None:
    """`site:channel:source`, e.g. `HOME:WX1:alsa_input.pci-0000_00_1f.3.analog-stereo`.
    `source` is a PulseAudio/PipeWire source name, or `default`."""
    spec = spec.strip()
    if not spec:
        return None
    parts = spec.split(":", 2)
    if len(parts) != 3 or not all(p.strip() for p in parts):
        raise ValueError("expected 'site:channel:source'")
    site, channel, source = (p.strip() for p in parts)
    return AudioInputConfig(site=site, channel=channel.upper(), source=source)


def ffmpeg_command(source: str) -> list[str]:
    return [
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
        "-f", "pulse", "-i", source,
        "-ac", "1", "-ar", str(BIN_RATE_HZ), "-f", "f32le", "-",
    ]  # fmt: skip


class AudioInputSource:
    """Reads mono float32 at `BIN_RATE_HZ` from a child process's stdout
    (ffmpeg in production, anything that writes f32le in tests)."""

    def __init__(self, command: list[str], chunk_samples: int = CHUNK_SAMPLES):
        self._command = command
        self._chunk_bytes = chunk_samples * 4
        self._proc: subprocess.Popen | None = None
        self._open()

    def _open(self) -> None:
        self._proc = subprocess.Popen(self._command, stdout=subprocess.PIPE, stdin=subprocess.DEVNULL)

    def read_chunk(self) -> np.ndarray:
        data = self._proc.stdout.read(self._chunk_bytes)
        if not data:
            raise StreamDead(f"audio input ended (exit code {self._proc.poll()})")
        usable = len(data) - len(data) % 4
        return np.frombuffer(data[:usable], dtype=np.float32)

    def reopen(self) -> None:
        self.stop()
        self._open()

    def stop(self) -> None:
        if self._proc is not None and self._proc.poll() is None:
            self._proc.terminate()
            try:
                self._proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self._proc.kill()


class AudioInputPipeline:
    def __init__(
        self,
        site: str,
        channel: str,
        publisher: ChannelPublisher,
        ring_buffer: ChannelRingBuffer,
        health: HealthTracker | None = None,
        live: bool = True,
    ):
        self.site = site
        self.channel = channel
        self._publisher = publisher
        self._ring_buffer = ring_buffer
        self._health = health or HealthTracker()
        self._voice_filter = VoiceBandFilter()
        self._live = live

    def process(self, audio: np.ndarray) -> None:
        if audio.size == 0:
            return
        self._ring_buffer.write(audio)
        self._health.sample(self.site, self.channel, audio)
        self._publisher.publish(TOPIC_SAME, self.site, self.channel, 22050, to_s16le(to_multimon_rate(audio)))
        if self._live:
            live_audio = self._voice_filter.process(audio)
            self._publisher.publish(TOPIC_STT, self.site, self.channel, 16000, to_s16le(to_stt_rate(live_audio)))

    def run_forever(self, source, stop: Callable[[], bool] | None = None) -> None:
        while stop is None or not stop():
            try:
                chunk = source.read_chunk()
            except StreamDead as exc:
                print(f"sdr-rx: {self.site}: {exc}; reopening audio input", file=sys.stderr)
                time.sleep(REOPEN_DELAY_S)
                source.reopen()
                continue
            self.process(chunk)
