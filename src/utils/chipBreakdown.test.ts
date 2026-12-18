import test from 'node:test';
import assert from 'node:assert/strict';
import { computeChipStacks, formatChipAmount } from './chipBreakdown';
import { formatSeatActionCallout } from './seatActionCalloutFormatter';
import { projectPublicSeatState, recordSeatAction } from '../backend/platform/seatActionHelper';
import type { RoomSeatState } from '../backend/platform/types';

test('computeChipStacks returns empty layout for zero or negative wagers', () => {
  assert.deepEqual(computeChipStacks(0).columns, []);
  assert.deepEqual(computeChipStacks(-50).columns, []);
});

test('computeChipStacks splits single high denominations into tactile multi-chip stacks', () => {
  const stack25 = computeChipStacks(25);
  assert.equal(stack25.columns.length, 1);
  assert.deepEqual(stack25.columns[0].chips, [5, 5, 5, 5, 5]);

  const stack100 = computeChipStacks(100);
  assert.equal(stack100.columns.length, 1);
  assert.deepEqual(stack100.columns[0].chips, [25, 25, 25, 25]);

  const stack500 = computeChipStacks(500);
  assert.equal(stack500.columns.length, 1);
  assert.deepEqual(stack500.columns[0].chips, [100, 100, 100, 100, 100]);
});

test('computeChipStacks produces side-by-side raised stack on Double Down', () => {
  const doubled = computeChipStacks(200, { isDoubled: true });
  assert.equal(doubled.columns.length, 2);
  assert.equal(doubled.columns[0].isRaisedStack, false);
  assert.equal(doubled.columns[1].isRaisedStack, true);
  assert.deepEqual(doubled.columns[0].chips, [25, 25, 25, 25]);
  assert.deepEqual(doubled.columns[1].chips, [25, 25, 25, 25]);
});

test('computeChipStacks caps huge wagers cleanly and marks overflow', () => {
  const whale = computeChipStacks(10000);
  assert.equal(whale.columns.length, 2);
  assert.equal(whale.totalDiscs, 12);
  assert.equal(whale.hasOverflowPlus, true);
  assert.equal(formatChipAmount(10000), '10,000');
});

test('formatSeatActionCallout formats public and secret actions with spoken cues', () => {
  const bet = formatSeatActionCallout({ kind: 'bet', seq: 1, amount: 100, sideBetTotal: 20 }, 'Alice');
  assert.ok(bet);
  assert.equal(bet.label, 'BET 100');
  assert.equal(bet.detail, '+20 side');
  assert.equal(bet.speechText, 'Alice: Bet 100');
  assert.equal(bet.isChipAction, true);

  const secretBet = formatSeatActionCallout({ kind: 'bet', seq: 1 }, 'Bob');
  assert.ok(secretBet);
  assert.equal(secretBet.label, 'BET IN');
  assert.equal(secretBet.speechText, 'Bob: Bet placed');

  const dbl = formatSeatActionCallout({ kind: 'double', seq: 2, amount: 100 }, 'Alice');
  assert.ok(dbl);
  assert.equal(dbl.label, 'DOUBLE 2×');
  assert.equal(dbl.detail, '+100');
  assert.equal(dbl.tone, 'amber');

  const hit = formatSeatActionCallout({ kind: 'hit', seq: 3 }, 'Alice');
  assert.ok(hit);
  assert.equal(hit.label, 'HIT');
  assert.equal(hit.isChipAction, false);
});

test('recordSeatAction increments deterministic seq and projectPublicSeatState respects secret bets', () => {
  const seat: RoomSeatState = {
    seatIndex: 6,
    playerId: 'p_1',
    isReady: true,
    hand: {
      cards: [],
      bet: 150,
      insuranceBet: 0,
      sideBets: { pair: 10, twentyOnePlusThree: 0 },
      sideBetPairWon: 0,
      sideBetPlus3Won: 0,
      isDoubled: false,
      status: 'playing',
      score: 0,
    },
  };

  recordSeatAction(seat, 'bet', 150, 10);
  assert.deepEqual(seat.lastAction, { kind: 'bet', seq: 1, amount: 150, sideBetTotal: 10 });

  // Tournament secret bet masks amount & hand bet publicly while still announcing the seat acted
  const masked = projectPublicSeatState(seat, { p_1: 'Alice' }, {}, true);
  assert.deepEqual(masked.lastAction, { kind: 'bet', seq: 1 });
  assert.equal(masked.hand?.bet, 0);

  // Regular/playing state projects full wager, doubled flag, and action sequence
  seat.hand!.isDoubled = true;
  seat.hand!.bet = 300;
  recordSeatAction(seat, 'double', 150);
  const revealed = projectPublicSeatState(seat, { p_1: 'Alice' }, {}, false);
  assert.deepEqual(revealed.lastAction, { kind: 'double', seq: 2, amount: 150 });
  assert.equal(revealed.hand?.isDoubled, true);
  assert.equal(revealed.hand?.bet, 300);
});
