import { soundManager } from '@/lib/sounds';
import type { SeatActionCalloutContent } from '@/utils/seatActionCalloutFormatter';

/**
 * Plays a subtle stereo-panned casino table sound cue synced to seat position
 * for bets, raises, hits, stands, splits, doubles, and insurance (without TTS speech).
 */
export function announceTableSeatAction(
  callout: SeatActionCalloutContent,
  opts?: { pan?: number; isMuted?: boolean }
): void {
  const muted = opts?.isMuted ?? soundManager.isMuted;
  if (muted) return;

  const pan = Math.max(-1, Math.min(1, opts?.pan ?? 0));

  if (callout.kind === 'double' || callout.kind === 'split') {
    soundManager.playChip(pan);
    setTimeout(() => {
      if (!soundManager.isMuted) soundManager.playChip(pan);
    }, 95);
  } else if (callout.isChipAction) {
    soundManager.playChip(pan);
  } else if (callout.kind === 'hit' || callout.kind === 'stand' || callout.kind === 'timeout_stand') {
    soundManager.playClick(pan);
  }
}

export function stopTableVoiceAnnouncements(): void {
  // No-op: TTS voice announcements removed; kept exported for clean caller compatibility.
}
