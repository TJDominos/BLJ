import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_CARD_DEAL_LEAD_MS,
  ACTION_CARD_LAND_MS,
  CARD_DEAL_STEP_MS,
  INITIAL_DEAL_ACTION_LEAD_MS,
  SPLIT_SECOND_HAND_STAGGER_MS,
  computeDealerCardDealDelayMs,
  computePlayerCardDealDelayMs,
  computePlayerScoreRevealDelayMs,
  didSettlementFollowPlayerCardAction,
} from './actionDealPacing';
import type { Table } from '@/types/blackjack';

test('HIT and DOUBLE wait for ACTION_CARD_DEAL_LEAD_MS before launching the new card', () => {
  const hitDelay = computePlayerCardDealDelayMs({
    cardIndex: 2,
    cardsLength: 3,
    seatDealRank: 0,
    activeDealtCount: 1,
    isSplitHandSeat: false,
    isSecondarySplitSlot: false,
    lastActionKind: 'hit',
  });
  const doubleDelay = computePlayerCardDealDelayMs({
    cardIndex: 2,
    cardsLength: 3,
    seatDealRank: 0,
    activeDealtCount: 1,
    isSplitHandSeat: false,
    isSecondarySplitSlot: false,
    lastActionKind: 'double',
  });

  assert.equal(hitDelay, ACTION_CARD_DEAL_LEAD_MS);
  assert.equal(doubleDelay, ACTION_CARD_DEAL_LEAD_MS);
  assert.ok(hitDelay >= 350, 'action callout must lead card launch visibly');
});

test('SPLIT keeps original cards immediate and staggers both new cards after the SPLIT callout', () => {
  const hand1Orig = computePlayerCardDealDelayMs({
    cardIndex: 0,
    cardsLength: 2,
    seatDealRank: 0,
    activeDealtCount: 1,
    isSplitHandSeat: true,
    isSecondarySplitSlot: false,
    lastActionKind: 'split',
  });
  const hand1New = computePlayerCardDealDelayMs({
    cardIndex: 1,
    cardsLength: 2,
    seatDealRank: 0,
    activeDealtCount: 1,
    isSplitHandSeat: true,
    isSecondarySplitSlot: false,
    lastActionKind: 'split',
  });
  const hand2New = computePlayerCardDealDelayMs({
    cardIndex: 1,
    cardsLength: 2,
    seatDealRank: 0,
    activeDealtCount: 1,
    isSplitHandSeat: true,
    isSecondarySplitSlot: true,
    lastActionKind: 'split',
  });

  assert.equal(hand1Orig, 0);
  assert.equal(hand1New, ACTION_CARD_DEAL_LEAD_MS);
  assert.equal(hand2New, ACTION_CARD_DEAL_LEAD_MS + SPLIT_SECOND_HAND_STAGGER_MS);
});

test('Initial 2-pass deal leads with BET callout before pass-1 card 0 and keeps dealer synced', () => {
  const pCard0 = computePlayerCardDealDelayMs({
    cardIndex: 0,
    cardsLength: 2,
    seatDealRank: 0,
    activeDealtCount: 1,
    isSplitHandSeat: false,
    isSecondarySplitSlot: false,
    lastActionKind: 'bet',
  });
  const dCard0 = computeDealerCardDealDelayMs(0, 1);
  const dExtra = computeDealerCardDealDelayMs(2, 1);

  assert.equal(pCard0, INITIAL_DEAL_ACTION_LEAD_MS);
  assert.equal(dCard0, INITIAL_DEAL_ACTION_LEAD_MS + CARD_DEAL_STEP_MS);
  assert.equal(dExtra, 0);
});

test('Score reveal waits until after action-dealt card lands', () => {
  assert.equal(
    computePlayerScoreRevealDelayMs({
      cardsLength: 3,
      isSplitHandSeat: false,
      isSecondarySplitSlot: false,
      lastActionKind: 'hit',
    }),
    ACTION_CARD_DEAL_LEAD_MS + ACTION_CARD_LAND_MS
  );
  assert.equal(
    computePlayerScoreRevealDelayMs({
      cardsLength: 2,
      isSplitHandSeat: true,
      isSecondarySplitSlot: true,
      lastActionKind: 'split',
    }),
    ACTION_CARD_DEAL_LEAD_MS + SPLIT_SECOND_HAND_STAGGER_MS + ACTION_CARD_LAND_MS
  );
  assert.equal(
    computePlayerScoreRevealDelayMs({
      cardsLength: 2,
      isSplitHandSeat: false,
      isSecondarySplitSlot: false,
      lastActionKind: 'bet',
    }),
    undefined
  );
});

test('didSettlementFollowPlayerCardAction detects card-dealing vs stand final actions', () => {
  const makeSeat = (userId: string | null, kind?: 'hit' | 'stand' | 'double'): Table['seats'][number] => ({
    userId,
    name: userId || '',
    isReady: Boolean(userId),
    hand: userId
      ? { cards: [], bet: 10, score: 20, status: 'stood' }
      : null,
    lastAction: kind ? { kind, seq: 2 } : null,
  });

  assert.equal(didSettlementFollowPlayerCardAction([makeSeat('u1', 'double')], [0]), true);
  assert.equal(didSettlementFollowPlayerCardAction([makeSeat('u1', 'hit')], [0]), true);
  assert.equal(didSettlementFollowPlayerCardAction([makeSeat('u1', 'stand')], [0]), false);
  // Multi-seat: seat 1 hit earlier, seat 0 stood last -> final action was stand
  assert.equal(
    didSettlementFollowPlayerCardAction([makeSeat('u2', 'stand'), makeSeat('u1', 'hit')], [1, 0]),
    false
  );
  // Multi-seat: seat 1 stood earlier, seat 0 doubled last -> final action dealt a card
  assert.equal(
    didSettlementFollowPlayerCardAction([makeSeat('u2', 'double'), makeSeat('u1', 'stand')], [1, 0]),
    true
  );
});
