import { ChaCha20Rng, deriveSeedHex, isValidSeedHex } from "@randseed/server-sdk";
import { createVrfShoe, shuffleShoeWithVrfRng } from "../gameRules";
import type { PlayingCard, SideBets } from "../../types/blackjack";
import { gameRules } from "../../config/gameRules";
import type {
  OnlineSubTableState,
  RoyalBlackjackRoomState,
  TableExecutionTarget,
} from "./types";

export { createVrfShoe, shuffleShoeWithVrfRng };

const LEGACY_FALLBACK_ROOT_SEED_HEX = "0".repeat(64);

export function isSubTable(target: TableExecutionTarget): target is OnlineSubTableState {
  return "id" in target && typeof (target as OnlineSubTableState).id === "string";
}

export function getTargetTableId(target: TableExecutionTarget): string {
  return isSubTable(target) ? target.id : "table_1";
}

export function resolveTableTarget(
  state: RoyalBlackjackRoomState,
  tableId?: string
): TableExecutionTarget | null {
  if (!tableId || tableId === "table_1" || tableId === state.matchId) {
    return state;
  }
  if (!state.customTables) {
    state.customTables = {};
  }
  return state.customTables[tableId] || null;
}

export function resolveStateRootSeed(state: RoyalBlackjackRoomState): string {
  if (isValidSeedHex(state.randomSeed)) {
    return state.randomSeed;
  }
  return deriveSeedHex(
    LEGACY_FALLBACK_ROOT_SEED_HEX,
    "state-fallback-root",
    state.matchId || "match",
    String(state.matchSeq || 1)
  );
}

export function restoreTargetRng(
  target: TableExecutionTarget,
  fallbackRootSeedHex?: string
): ChaCha20Rng {
  if (
    target.rngState &&
    isValidSeedHex(target.rngState.seedHex) &&
    Number.isSafeInteger(target.rngState.stream) &&
    target.rngState.stream >= 0 &&
    Number.isSafeInteger(target.rngState.wordPos) &&
    target.rngState.wordPos >= 0
  ) {
    return ChaCha20Rng.fromState(target.rngState);
  }
  const rootHex =
    fallbackRootSeedHex && isValidSeedHex(fallbackRootSeedHex)
      ? fallbackRootSeedHex
      : !isSubTable(target) && isValidSeedHex(target.randomSeed)
      ? target.randomSeed
      : LEGACY_FALLBACK_ROOT_SEED_HEX;
  const tableId = isSubTable(target) ? target.id : "table_1";
  return ChaCha20Rng.fromDerived(
    rootHex,
    "table_fallback_rng",
    tableId,
    String(target.roundsPlayed || 0)
  );
}

export function reshuffleTargetShoeWithVrf(
  target: TableExecutionTarget,
  fallbackRootSeedHex?: string
): void {
  const rng = restoreTargetRng(target, fallbackRootSeedHex);
  target.deck = shuffleShoeWithVrfRng(rng, gameRules.deckCount);
  target.discardCount = 0;
  target.shuffleSeq = (target.shuffleSeq || 0) + 1;
  target.rngState = rng.getState();
}

export function drawCardFromShoe(
  target: TableExecutionTarget,
  fallbackRootSeedHex?: string
): PlayingCard {
  if (target.deck.length === 0) {
    reshuffleTargetShoeWithVrf(target, fallbackRootSeedHex);
  }
  target.discardCount += 1;
  return target.deck.pop()!;
}

/**
 * 权威手牌点数计算（A 软硬点自动降级：<=21 时尽量取 11，爆牌前自动降为 1）
 */
export function calculateHandScore(cards: PlayingCard[], includeHidden = false): number {
  let score = 0;
  let aces = 0;
  for (const c of cards) {
    if (c.isHidden && !includeHidden) continue;
    if (c.value === "A") {
      aces += 1;
      score += 11;
    } else if (["J", "Q", "K"].includes(c.value)) {
      score += 10;
    } else {
      score += parseInt(c.value, 10);
    }
  }
  while (score > 21 && aces > 0) {
    score -= 10;
    aces -= 1;
  }
  return score;
}

/**
 * 权威边注计算（Perfect Pair 完美对子 + 21+3 三张扑克组合）
 * 严格基于发牌初始前两张牌与庄家明牌判定，分牌后不再重复触发
 */
export function evaluateSideBets(
  c1: PlayingCard,
  c2: PlayingCard,
  dealerUp: PlayingCard,
  sideBets: SideBets
): { pairWin: number; plus3Win: number; totalSideWin: number } {
  let pairMult = 0;
  if (c1.value === c2.value) {
    if (c1.suit === c2.suit) {
      pairMult = gameRules.sideBets.perfectPair.perfect;
    } else {
      const c1Red = c1.suit === "hearts" || c1.suit === "diamonds";
      const c2Red = c2.suit === "hearts" || c2.suit === "diamonds";
      pairMult =
        c1Red === c2Red
          ? gameRules.sideBets.perfectPair.colored
          : gameRules.sideBets.perfectPair.mixed;
    }
  }

  let plus3Mult = 0;
  const cards = [c1, c2, dealerUp];
  const suits = cards.map((c) => c.suit);
  const values = cards.map((c) => c.value);
  const isFlush = suits[0] === suits[1] && suits[1] === suits[2];
  const valueMap: Record<string, number> = {
    "2": 2,
    "3": 3,
    "4": 4,
    "5": 5,
    "6": 6,
    "7": 7,
    "8": 8,
    "9": 9,
    "10": 10,
    J: 11,
    Q: 12,
    K: 13,
    A: 14,
  };
  const sortedVals = values.map((v) => valueMap[v]).sort((a, b) => a - b);
  const isStraight =
    (sortedVals[0] + 1 === sortedVals[1] && sortedVals[1] + 1 === sortedVals[2]) ||
    (sortedVals[0] === 2 && sortedVals[1] === 3 && sortedVals[2] === 14);
  const isThreeOfAKind = values[0] === values[1] && values[1] === values[2];

  if (isThreeOfAKind && isFlush) {
    plus3Mult = gameRules.sideBets.twentyOnePlusThree.suitedThreeOfAKind;
  } else if (isStraight && isFlush) {
    plus3Mult = gameRules.sideBets.twentyOnePlusThree.straightFlush;
  } else if (isThreeOfAKind) {
    plus3Mult = gameRules.sideBets.twentyOnePlusThree.threeOfAKind;
  } else if (isStraight) {
    plus3Mult = gameRules.sideBets.twentyOnePlusThree.straight;
  } else if (isFlush) {
    plus3Mult = gameRules.sideBets.twentyOnePlusThree.flush;
  }

  const pairWin = pairMult > 0 ? sideBets.pair * (pairMult + 1) : 0;
  const plus3Win = plus3Mult > 0 ? sideBets.twentyOnePlusThree * (plus3Mult + 1) : 0;
  return { pairWin, plus3Win, totalSideWin: pairWin + plus3Win };
}
