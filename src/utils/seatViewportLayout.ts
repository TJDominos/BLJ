import type { Table } from '@/store/gameStore';

export type SeatCalloutPlacement = 'cards-lower' | 'pre-deal';

/**
 * Only reserve extra bottom padding for the Side Bets tray while the table is
 * in the waiting/betting phase (where DealControlHUD renders the Side Bets drawer).
 * During the playing/action phase, ActiveTurnHUD replaces DealControlHUD, so
 * reserving Side Bets height would create excess gap and push cards into the dealer.
 */
export function shouldReserveSideBetHudSpace(
  sideBetsEnabled: boolean,
  tableStatus: Table['status']
): boolean {
  return sideBetsEnabled && tableStatus === 'waiting';
}

export function getSeatsContainerBottomPaddingClass(
  sideBetsEnabled: boolean,
  tableStatus: Table['status']
): string {
  if (shouldReserveSideBetHudSpace(sideBetsEnabled, tableStatus)) {
    return 'pb-[126px] sm:pb-[118px] md:pb-[122px] [@media(max-height:760px)]:pb-[100px]';
  }
  return 'pb-[80px] sm:pb-[66px] md:pb-[68px] [@media(max-height:760px)]:pb-[58px]';
}

/**
 * Whenever cards are visible on a seat, anchor the action callout on the lower
 * half of the card stack so it can never obscure the hand total badge above the cards.
 */
export function getSeatCalloutPlacement(hasVisibleCards: boolean): SeatCalloutPlacement {
  return hasVisibleCards ? 'cards-lower' : 'pre-deal';
}
