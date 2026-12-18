import type { SeatActionEvent, SeatActionKind } from '@/types/blackjack';

export type SeatActionTone = 'gold' | 'emerald' | 'crimson' | 'amber' | 'sky' | 'violet' | 'slate';

export interface SeatActionCalloutContent {
  kind: SeatActionKind;
  label: string;
  detail?: string;
  speechText: string;
  tone: SeatActionTone;
  isChipAction: boolean;
}

function formatAmt(amount?: number): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return '';
  return amount % 1 !== 0 ? amount.toFixed(2) : String(Math.round(amount));
}

export function formatSeatActionCallout(
  action: SeatActionEvent | null | undefined,
  playerName?: string
): SeatActionCalloutContent | null {
  if (!action || !action.kind) return null;
  const cleanName = (playerName || '').trim();
  const speaker = cleanName && cleanName !== 'Player' ? `${cleanName}: ` : '';
  const amtStr = formatAmt(action.amount);

  switch (action.kind) {
    case 'bet': {
      const sideStr = formatAmt(action.sideBetTotal);
      return {
        kind: 'bet',
        label: amtStr ? `BET ${amtStr}` : 'BET IN',
        detail: sideStr ? `+${sideStr} side` : undefined,
        speechText: amtStr ? `${speaker}Bet ${amtStr}` : `${speaker}Bet placed`,
        tone: 'gold',
        isChipAction: true,
      };
    }
    case 'hit':
      return {
        kind: 'hit',
        label: 'HIT',
        speechText: `${speaker}Hit`,
        tone: 'emerald',
        isChipAction: false,
      };
    case 'stand':
      return {
        kind: 'stand',
        label: 'STAND',
        speechText: `${speaker}Stand`,
        tone: 'crimson',
        isChipAction: false,
      };
    case 'double':
      return {
        kind: 'double',
        label: 'DOUBLE 2×',
        detail: amtStr ? `+${amtStr}` : undefined,
        speechText: amtStr ? `${speaker}Double down, plus ${amtStr}` : `${speaker}Double down`,
        tone: 'amber',
        isChipAction: true,
      };
    case 'split':
      return {
        kind: 'split',
        label: 'SPLIT',
        detail: amtStr ? `+${amtStr}` : undefined,
        speechText: amtStr ? `${speaker}Split, plus ${amtStr}` : `${speaker}Split`,
        tone: 'sky',
        isChipAction: true,
      };
    case 'insurance':
      return {
        kind: 'insurance',
        label: 'INSURANCE',
        detail: amtStr ? `+${amtStr}` : undefined,
        speechText: amtStr ? `${speaker}Insurance ${amtStr}` : `${speaker}Insurance`,
        tone: 'violet',
        isChipAction: true,
      };
    case 'timeout_stand':
      return {
        kind: 'timeout_stand',
        label: 'AUTO STAND',
        speechText: `${speaker}Auto stand`,
        tone: 'slate',
        isChipAction: false,
      };
    default:
      return null;
  }
}
