import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getSeatCalloutPlacement,
  getSeatsContainerBottomPaddingClass,
  shouldReserveSideBetHudSpace,
} from './seatViewportLayout';

test('shouldReserveSideBetHudSpace reserves space only during waiting with side bets enabled', () => {
  assert.equal(shouldReserveSideBetHudSpace(true, 'waiting'), true);
  assert.equal(shouldReserveSideBetHudSpace(false, 'waiting'), false);
  assert.equal(shouldReserveSideBetHudSpace(true, 'playing'), false);
  assert.equal(shouldReserveSideBetHudSpace(false, 'playing'), false);
  assert.equal(shouldReserveSideBetHudSpace(true, 'paused'), false);
});

test('getSeatsContainerBottomPaddingClass drops side-bet reserve during playing action phase', () => {
  const waitingWithSide = getSeatsContainerBottomPaddingClass(true, 'waiting');
  const playingWithSide = getSeatsContainerBottomPaddingClass(true, 'playing');
  const playingWithoutSide = getSeatsContainerBottomPaddingClass(false, 'playing');

  assert.equal(playingWithSide, playingWithoutSide);
  assert.notEqual(waitingWithSide, playingWithSide);
  assert.match(playingWithSide, /\[@media\(max-height:760px\)\]:pb-\[58px\]/);
  assert.match(waitingWithSide, /\[@media\(max-height:760px\)\]:pb-\[100px\]/);
});

test('getSeatCalloutPlacement anchors callouts on the lower card half whenever cards are visible', () => {
  assert.equal(getSeatCalloutPlacement(true), 'cards-lower');
  assert.equal(getSeatCalloutPlacement(false), 'pre-deal');
});
