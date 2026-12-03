export function voiceWavFixture() {
  const bytes = new Uint8Array(44 + 32_000);
  const view = new DataView(bytes.buffer);
  for (const [offset, value] of [
    [0, "RIFF"],
    [8, "WAVE"],
    [12, "fmt "],
    [36, "data"],
  ] as const)
    bytes.set(new TextEncoder().encode(value), offset);
  view.setUint32(4, bytes.length - 8, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, 32_000, true);
  return bytes;
}

/** One second of the quietest sound a live microphone sends: every sample one step off zero. */
export function soundingVoiceWavFixture() {
  const bytes = voiceWavFixture();
  const view = new DataView(bytes.buffer);
  for (let offset = 44; offset < bytes.length; offset += 2) {
    view.setInt16(offset, offset % 4 === 0 ? 1 : -1, true);
  }
  return bytes;
}
