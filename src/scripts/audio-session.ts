/**
 * iPhones mute the Web Audio API while the ring/silent switch is on silent, unless the page says it
 * plays media, as a video with sound does (Safari 17+: navigator.audioSession). The talk's voice and
 * the loop station's sounds are Web Audio, so without this a phone on silent hears nothing at all.
 *
 * Call it in the tap that starts the sound, before it plays. `record`: the microphone is open too
 * ('play-and-record', which plays through the switch as well); a session already recording stays so.
 * Elsewhere (no navigator.audioSession) it does nothing.
 */
export function playThroughSilentSwitch(record = false): void {
  const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
  if (!session) return;
  const want = record ? 'play-and-record' : 'playback';
  if (session.type === want || (!record && session.type === 'play-and-record')) return;
  try {
    session.type = want;
  } catch {
    // A type this browser doesn't know: as it was.
  }
}
