import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  captureRoomClockAnchor,
  computeDisplayedCountdownSeconds,
} from "../../lib/roomClock";
import type { PlayingCard } from "../../types/blackjack";
import { buildTableActionGuards } from "./actionGuards";
import { royalBlackjackGameServer } from "./gameServer";
import { registerLocalLedgerPersistenceAdapter } from "./platformLedgerStore";
import {
  POST_SETTLEMENT_BET_BUFFER_MS,
  RESHUFFLE_TURN_OFFSET_MS,
} from "./roomClockDeadlines";
import type { RoyalBlackjackRoomState } from "./types";

const c = (value: PlayingCard["value"], suit: PlayingCard["suit"]): PlayingCard => ({ suit, value });

function buildDeck(popOrderCards: PlayingCard[], padCount = 260): PlayingCard[] {
  const filler: PlayingCard[] = Array.from({ length: padCount }, (_, i) =>
    c(i % 2 === 0 ? "2" : "3", "clubs")
  );
  return [...filler, ...[...popOrderCards].reverse()];
}

async function initTable(initialCoins = 5000): Promise<RoyalBlackjackRoomState> {
  const initRes = await royalBlackjackGameServer.init({
    matchId: "m_shuffle_timer_test",
    gameId: "local-game",
    players: ["p1"],
    matchSeq: 1,
    options: {
      mode: "regular",
      minBet: 10,
      maxBet: 500,
      actionTimeLimitSec: 20,
      initialWalletCoins: { p1: initialCoins },
    },
  });
  return initRes.state;
}

async function tickInput(
  state: RoyalBlackjackRoomState,
  tick: number,
  serverTimeMs: number,
  inputs: Array<{ playerId: string; data: Record<string, unknown> }>
) {
  return royalBlackjackGameServer.tick(
    {
      tick,
      elapsedSeconds: Math.floor((serverTimeMs - 1_700_000_000_000) / 1000),
      serverTimeMs,
      inputs: inputs.map((inp, idx) => ({
        playerId: inp.playerId,
        actionId: `shuf_${tick}_${idx}`,
        data: inp.data as never,
      })),
    },
    state,
    state.players
  );
}

function guardOf(
  state: RoyalBlackjackRoomState,
  kind: "joinSeat" | "placeBets" | "turn",
  seatIndex: number
): string {
  const guards = buildTableActionGuards(state, "table_1", state);
  const token = guards[kind][String(seatIndex)];
  assert.ok(token, `Missing ${kind} guard for seat ${seatIndex}`);
  return token;
}

describe("Shuffle animation pause & authoritative countdown timing", () => {
  before(() => {
    registerLocalLedgerPersistenceAdapter({ load: () => null, save: () => {} });
  });

  after(() => {
    registerLocalLedgerPersistenceAdapter(null);
  });

  it("computeDisplayedCountdownSeconds clamps post-shuffle buffer cleanly to actionTimeLimitSec", () => {
    const T0 = 1_700_000_000_000;
    const deadlineMs = T0 + 20_000 + RESHUFFLE_TURN_OFFSET_MS; // T0 + 23_500ms
    const anchor = captureRoomClockAnchor(T0, 1000);

    // Right after a 3200ms shuffle finishes (elapsed = 3200ms -> 20.3s remaining -> clamped to 20s)
    assert.equal(computeDisplayedCountdownSeconds(deadlineMs, anchor, 20, 1000 + 3200), 20);
    // At 3500ms (exact start of 20s window) -> 20s
    assert.equal(computeDisplayedCountdownSeconds(deadlineMs, anchor, 20, 1000 + 3500), 20);
    // At 4600ms (1.1s into turn -> 18.9s left) -> 19s
    assert.equal(computeDisplayedCountdownSeconds(deadlineMs, anchor, 20, 1000 + 4600), 19);
    // At exact deadline -> 0s
    assert.equal(computeDisplayedCountdownSeconds(deadlineMs, anchor, 20, 1000 + 23500), 0);
    // Invalid deadline -> null
    assert.equal(computeDisplayedCountdownSeconds(null, anchor, 20, 1000), null);
  });

  it("extends turnDeadlineMs by RESHUFFLE_TURN_OFFSET_MS on initial-deal cut-card reshuffle", async () => {
    const T0 = 1_700_000_010_000;
    let state = await initTable();
    state = (
      await tickInput(state, 1, T0 - 2_000, [
        {
          playerId: "p1",
          data: { action: "join_seat", tableId: "table_1", seatIndex: 0, actionGuard: guardOf(state, "joinSeat", 0) },
        },
      ])
    ).state;

    // Below cut card (25% of 312 = 78 cards) -> dealInitialCards must reshuffle
    state.deck = buildDeck([c("8", "spades"), c("6", "clubs"), c("5", "hearts"), c("9", "diamonds")], 10);
    const prevShuffleSeq = state.shuffleSeq || 0;

    const dealRes = await tickInput(state, 2, T0, [
      {
        playerId: "p1",
        data: {
          action: "place_bets",
          tableId: "table_1",
          seatIndices: [0],
          amount: 50,
          sideBets: { pair: 0, twentyOnePlusThree: 0 },
          actionGuard: guardOf(state, "placeBets", 0),
        },
      },
    ]);
    assert.equal(dealRes.actionResults?.[0]?.status, "applied");
    state = dealRes.state;
    assert.ok((state.shuffleSeq || 0) > prevShuffleSeq, "Expected cut-card reshuffle");
    if (state.phase === "playing") {
      assert.equal(state.turnDeadlineMs, T0 + 20_000 + RESHUFFLE_TURN_OFFSET_MS);
    } else {
      // If VRF reshuffle dealt an immediate natural blackjack, betDeadlineMs must also include reshuffle offset
      assert.equal(
        state.betDeadlineMs,
        T0 + 20_000 + POST_SETTLEMENT_BET_BUFFER_MS + RESHUFFLE_TURN_OFFSET_MS
      );
    }
  });

  it("extends betDeadlineMs by RESHUFFLE_TURN_OFFSET_MS when dealer draw triggers reshuffle during settlement", async () => {
    const T0 = 1_700_000_050_000;
    let state = await initTable();
    state = (
      await tickInput(state, 1, T0 - 2_000, [
        {
          playerId: "p1",
          data: { action: "join_seat", tableId: "table_1", seatIndex: 0, actionGuard: guardOf(state, "joinSeat", 0) },
        },
      ])
    ).state;

    state.deck = buildDeck([
      c("K", "spades"), // player c1
      c("6", "clubs"), // dealer up
      c("9", "hearts"), // player c2 (19)
      c("6", "diamonds"), // dealer hole (12 -> must draw!)
    ]);

    state = (
      await tickInput(state, 2, T0, [
        {
          playerId: "p1",
          data: {
            action: "place_bets",
            tableId: "table_1",
            seatIndices: [0],
            amount: 50,
            sideBets: { pair: 0, twentyOnePlusThree: 0 },
            actionGuard: guardOf(state, "placeBets", 0),
          },
        },
      ])
    ).state;

    // Empty the shoe before Stand so dealer's mandatory draw triggers a reshuffle during settlement
    state.deck = [];
    const prevShuffleSeq = state.shuffleSeq || 0;

    const standAt = T0 + 4_000;
    const standRes = await tickInput(state, 3, standAt, [
      {
        playerId: "p1",
        data: {
          action: "stand",
          tableId: "table_1",
          seatIndex: 0,
          actionGuard: guardOf(state, "turn", 0),
        },
      },
    ]);
    assert.equal(standRes.actionResults?.[0]?.status, "applied");
    state = standRes.state;
    assert.equal(state.phase, "settled");
    assert.ok((state.shuffleSeq || 0) > prevShuffleSeq);
    assert.equal(
      state.betDeadlineMs,
      standAt + 20_000 + POST_SETTLEMENT_BET_BUFFER_MS + RESHUFFLE_TURN_OFFSET_MS
    );
  });

  it("extends betDeadlineMs when final-seat double_down triggers reshuffle before settlement", async () => {
    const T0 = 1_700_000_090_000;
    let state = await initTable();
    state = (
      await tickInput(state, 1, T0 - 2_000, [
        {
          playerId: "p1",
          data: { action: "join_seat", tableId: "table_1", seatIndex: 0, actionGuard: guardOf(state, "joinSeat", 0) },
        },
      ])
    ).state;

    state.deck = buildDeck([
      c("5", "spades"), // player c1
      c("K", "clubs"), // dealer up
      c("6", "hearts"), // player c2 (11)
      c("8", "diamonds"), // dealer hole (18 -> dealer stands without drawing)
    ]);

    state = (
      await tickInput(state, 2, T0, [
        {
          playerId: "p1",
          data: {
            action: "place_bets",
            tableId: "table_1",
            seatIndices: [0],
            amount: 50,
            sideBets: { pair: 0, twentyOnePlusThree: 0 },
            actionGuard: guardOf(state, "placeBets", 0),
          },
        },
      ])
    ).state;

    // Empty shoe before double_down -> double_down triggers reshuffle, then dealer stands on 18 -> settles
    state.deck = [];
    const prevShuffleSeq = state.shuffleSeq || 0;

    const dblAt = T0 + 3_000;
    const dblRes = await tickInput(state, 3, dblAt, [
      {
        playerId: "p1",
        data: {
          action: "double_down",
          tableId: "table_1",
          seatIndex: 0,
          actionGuard: guardOf(state, "turn", 0),
        },
      },
    ]);
    assert.equal(dblRes.actionResults?.[0]?.status, "applied");
    state = dblRes.state;
    assert.equal(state.phase, "settled");
    assert.ok((state.shuffleSeq || 0) > prevShuffleSeq);
    assert.equal(
      state.betDeadlineMs,
      dblAt + 20_000 + POST_SETTLEMENT_BET_BUFFER_MS + RESHUFFLE_TURN_OFFSET_MS
    );
  });
});
