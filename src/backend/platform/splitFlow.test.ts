import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { gameRules } from "../../config/gameRules";
import type { PlayingCard } from "../../types/blackjack";
import { buildTableActionGuards } from "./actionGuards";
import { royalBlackjackGameServer } from "./gameServer";
import { registerLocalLedgerPersistenceAdapter } from "./platformLedgerStore";
import { RESHUFFLE_TURN_OFFSET_MS } from "./roomClockDeadlines";
import type { RoyalBlackjackRoomState } from "./types";

const c = (value: PlayingCard["value"], suit: PlayingCard["suit"]): PlayingCard => ({ suit, value });

function buildDeterministicDeck(popOrderCards: PlayingCard[], padCount = 260): PlayingCard[] {
  const filler: PlayingCard[] = Array.from({ length: padCount }, (_, i) =>
    c(i % 2 === 0 ? "2" : "3", "clubs")
  );
  return [...filler, ...[...popOrderCards].reverse()];
}

async function initRegularTable(players: string[], initialCoins = 5000): Promise<RoyalBlackjackRoomState> {
  const initialWalletCoins: Record<string, number> = {};
  for (const p of players) initialWalletCoins[p] = initialCoins;
  const initRes = await royalBlackjackGameServer.init({
    matchId: "m_split_test",
    gameId: "local-game",
    players,
    matchSeq: 1,
    options: { mode: "regular", minBet: 10, maxBet: 500, actionTimeLimitSec: 20, initialWalletCoins },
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
        actionId: `act_${tick}_${idx}`,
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

async function sendTurn(
  state: RoyalBlackjackRoomState,
  tick: number,
  atMs: number,
  playerId: string,
  action: "split" | "hit" | "stand",
  seatIndex: number
) {
  const res = await tickInput(state, tick, atMs, [
    {
      playerId,
      data: { action, tableId: "table_1", seatIndex, actionGuard: guardOf(state, "turn", seatIndex) },
    },
  ]);
  assert.equal(res.actionResults?.[0]?.status, "applied", `${action} on seat ${seatIndex} failed`);
  return res.state;
}

async function setupDealtHand(opts: {
  popOrderCards: PlayingCard[];
  withSideBets: boolean;
  startMs: number;
}): Promise<RoyalBlackjackRoomState> {
  let state = await initRegularTable(["p1"], 5000);
  state = (
    await tickInput(state, 1, opts.startMs - 2_000, [
      {
        playerId: "p1",
        data: {
          action: "join_seat",
          tableId: "table_1",
          seatIndex: 0,
          actionGuard: guardOf(state, "joinSeat", 0),
        },
      },
    ])
  ).state;
  state.deck = buildDeterministicDeck(opts.popOrderCards);

  const dealRes = await tickInput(state, 2, opts.startMs, [
    {
      playerId: "p1",
      data: {
        action: "place_bets",
        tableId: "table_1",
        seatIndices: [0],
        amount: 100,
        sideBets: opts.withSideBets
          ? { pair: 10, twentyOnePlusThree: 10 }
          : { pair: 0, twentyOnePlusThree: 0 },
        actionGuard: guardOf(state, "placeBets", 0),
      },
    },
  ]);
  assert.equal(dealRes.actionResults?.[0]?.status, "applied");
  return dealRes.state;
}

describe("Split turn flow & timer integrity (with and without side bets)", () => {
  before(() => {
    registerLocalLedgerPersistenceAdapter({ load: () => null, save: () => {} });
  });

  after(() => {
    registerLocalLedgerPersistenceAdapter(null);
  });

  for (const withSideBets of [false, true]) {
    const label = withSideBets ? "WITH side bets" : "WITHOUT side bets";

    it(`keeps player turn active on Hand 1 then Hand 2 for non-Ace pair (${label})`, async () => {
      const T0 = 1_700_000_010_000;
      let state = await setupDealtHand({
        withSideBets,
        startMs: T0,
        popOrderCards: [
          c("8", "spades"), // seat 0 c1
          c("8", "spades"), // dealer up (Perfect Pair + Suited Trips when side bets active)
          c("8", "spades"), // seat 0 c2
          c("9", "clubs"), // dealer hole (17 -> dealer stands)
          c("3", "clubs"), // Hand 1 split draw -> 11
          c("4", "diamonds"), // Hand 2 split draw -> 12
          c("9", "hearts"), // Hand 1 hit -> 20
        ],
      });

      assert.equal(state.phase, "playing");
      assert.equal(state.currentTurnSeatIndex, 0);
      assert.equal(state.turnDeadlineMs, T0 + 20_000);
      assert.equal(state.seats[0].hand?.sideBetPairWon, withSideBets ? 260 : 0);
      assert.equal(state.seats[0].hand?.sideBetPlus3Won, withSideBets ? 1010 : 0);

      const splitAt = T0 + 5_000;
      state = await sendTurn(state, 3, splitAt, "p1", "split", 0);

      assert.equal(state.phase, "playing", "Split must NOT auto-settle the round");
      assert.equal(state.currentTurnSeatIndex, 0, "Turn must remain on Hand 1");
      assert.equal(state.turnDeadlineMs, splitAt + 20_000, "Split must refresh turn deadline");
      assert.equal(state.seats[0].hand?.status, "playing");
      assert.equal(state.seats[0].hand?.score, 11);
      assert.equal(state.seats[1].isSplitHand, true);
      assert.equal(state.seats[1].originalSeatIndex, 0);
      assert.equal(state.seats[1].hand?.status, "playing");
      assert.equal(state.seats[1].hand?.score, 12);
      assert.deepEqual(state.seats[1].hand?.sideBets, { pair: 0, twentyOnePlusThree: 0 });
      assert.equal(state.seats[1].hand?.sideBetPairWon, 0);
      assert.equal(state.seats[1].hand?.sideBetPlus3Won, 0);

      // Hit Hand 1 -> 20, still active
      state = await sendTurn(state, 4, T0 + 7_000, "p1", "hit", 0);
      assert.equal(state.currentTurnSeatIndex, 0);
      assert.equal(state.seats[0].hand?.score, 20);
      assert.equal(state.seats[0].hand?.status, "playing");

      // Stand Hand 1 -> cleanly advances to Hand 2 with fresh deadline
      const stand1At = T0 + 9_000;
      state = await sendTurn(state, 5, stand1At, "p1", "stand", 0);
      assert.equal(state.phase, "playing");
      assert.equal(state.currentTurnSeatIndex, 1);
      assert.equal(state.turnDeadlineMs, stand1At + 20_000);
      assert.equal(state.seats[1].hand?.status, "playing");

      // Stand Hand 2 -> settle round (H1 20 vs 17 win +200; H2 12 vs 17 lose +0; side bets paid once)
      state = await sendTurn(state, 6, T0 + 11_000, "p1", "stand", 1);
      assert.equal(state.phase, "settled");
      assert.equal(state.seats[0].hand?.status, "won");
      assert.equal(state.seats[1].hand?.status, "lost");

      const expectedBalance = withSideBets
        ? 5000 - 100 - 20 - 100 + 200 + (10 + 250) + (10 + 1000)
        : 5000 - 100 - 100 + 200;
      assert.equal(state.balances.p1, expectedBalance);
    });

    it(`refreshes deadline on late-turn split so Hand 1 is never auto-stood (${label})`, async () => {
      const T0 = 1_700_000_050_000;
      let state = await setupDealtHand({
        withSideBets,
        startMs: T0,
        popOrderCards: [
          c("7", "hearts"),
          c("5", "clubs"),
          c("7", "diamonds"),
          c("9", "spades"),
          c("4", "clubs"),
          c("6", "hearts"),
        ],
      });

      const lateSplitAt = T0 + 19_000; // 1s before original deadline
      state = await sendTurn(state, 3, lateSplitAt, "p1", "split", 0);
      assert.equal(state.turnDeadlineMs, lateSplitAt + 20_000);

      // Advance past original T0 + 20_000 deadline
      state = (await tickInput(state, 4, T0 + 22_000, [])).state;
      assert.equal(state.phase, "playing");
      assert.equal(state.currentTurnSeatIndex, 0);
      assert.equal(state.seats[0].hand?.status, "playing");
    });

    it(`lets player act on split Aces when hitSplitAces is enabled (${label})`, async () => {
      assert.equal(gameRules.hitSplitAces, true);
      const T0 = 1_700_000_090_000;
      let state = await setupDealtHand({
        withSideBets,
        startMs: T0,
        popOrderCards: [
          c("A", "spades"),
          c("6", "clubs"),
          c("A", "hearts"),
          c("K", "diamonds"),
          c("4", "diamonds"), // Hand 1: A+4 = 15
          c("5", "clubs"), // Hand 2: A+5 = 16
          c("2", "spades"), // Hand 1 hit -> 17
          c("3", "hearts"), // Hand 2 hit -> 19
          c("K", "clubs"), // Dealer bust
        ],
      });

      const splitAt = T0 + 4_000;
      state = await sendTurn(state, 3, splitAt, "p1", "split", 0);
      assert.equal(state.phase, "playing", "Split Aces must NOT auto-settle");
      assert.equal(state.currentTurnSeatIndex, 0);
      assert.equal(state.turnDeadlineMs, splitAt + 20_000);
      assert.equal(state.seats[0].hand?.status, "playing");
      assert.equal(state.seats[1].hand?.status, "playing");

      state = await sendTurn(state, 4, T0 + 6_000, "p1", "hit", 0);
      assert.equal(state.seats[0].hand?.score, 17);
      state = await sendTurn(state, 5, T0 + 8_000, "p1", "stand", 0);
      assert.equal(state.phase, "playing");
      assert.equal(state.currentTurnSeatIndex, 1);

      state = await sendTurn(state, 6, T0 + 10_000, "p1", "hit", 1);
      assert.equal(state.seats[1].hand?.score, 19);
      state = await sendTurn(state, 7, T0 + 12_000, "p1", "stand", 1);
      assert.equal(state.phase, "settled");
      assert.equal(state.seats[0].hand?.status, "won");
      assert.equal(state.seats[1].hand?.status, "won");
    });

    it(`advances cleanly to Hand 2 when Hand 1 draws 21 (${label})`, async () => {
      const T0 = 1_700_000_130_000;
      let state = await setupDealtHand({
        withSideBets,
        startMs: T0,
        popOrderCards: [
          c("K", "spades"),
          c("7", "clubs"),
          c("K", "hearts"),
          c("9", "diamonds"),
          c("A", "clubs"), // Hand 1 -> 21 (auto-stood)
          c("6", "spades"), // Hand 2 -> 16 (must stay playing!)
        ],
      });

      const splitAt = T0 + 3_000;
      state = await sendTurn(state, 3, splitAt, "p1", "split", 0);
      assert.equal(state.phase, "playing");
      assert.equal(state.seats[0].hand?.status, "stood");
      assert.equal(state.seats[0].hand?.score, 21);
      assert.equal(state.currentTurnSeatIndex, 1);
      assert.equal(state.seats[1].hand?.status, "playing");
      assert.equal(state.turnDeadlineMs, splitAt + 20_000);
    });
  }

  it("adds reshuffle offset to turnDeadlineMs when split triggers mid-shoe reshuffle", async () => {
    const T0 = 1_700_000_170_000;
    let state = await setupDealtHand({
      withSideBets: true,
      startMs: T0,
      popOrderCards: [c("8", "clubs"), c("5", "diamonds"), c("8", "hearts"), c("9", "spades")],
    });
    state.deck = [c("3", "diamonds")]; // newC1 -> 11 (playing), newC2 triggers reshuffle
    const prevShuffleSeq = state.shuffleSeq || 0;

    const splitAt = T0 + 4_000;
    state = await sendTurn(state, 3, splitAt, "p1", "split", 0);
    assert.ok((state.shuffleSeq || 0) > prevShuffleSeq);
    assert.equal(state.phase, "playing");
    assert.equal(state.currentTurnSeatIndex, 0);
    assert.equal(state.turnDeadlineMs, splitAt + 20_000 + RESHUFFLE_TURN_OFFSET_MS);
  });

  it("shifts higher seats' originalSeatIndex accurately during multi-player splits", async () => {
    const T0 = 1_700_000_210_000;
    let state = await initRegularTable(["p1", "p2"], 5000);

    state = (
      await tickInput(state, 1, T0 - 4_000, [
        {
          playerId: "p1",
          data: { action: "join_seat", tableId: "table_1", seatIndex: 0, actionGuard: guardOf(state, "joinSeat", 0) },
        },
      ])
    ).state;
    state = (
      await tickInput(state, 2, T0 - 3_000, [
        {
          playerId: "p2",
          data: { action: "join_seat", tableId: "table_1", seatIndex: 2, actionGuard: guardOf(state, "joinSeat", 2) },
        },
      ])
    ).state;

    // Sequential turnOrder deals seat 2 (p2) before seat 0 (p1)
    state.deck = buildDeterministicDeck([
      c("9", "spades"), // p2 c1
      c("8", "hearts"), // p1 c1
      c("6", "clubs"), // dealer up
      c("9", "clubs"), // p2 c2
      c("8", "diamonds"), // p1 c2
      c("K", "spades"), // dealer hole
      c("2", "hearts"), // p2 split H1
      c("3", "clubs"), // p2 split H2
      c("4", "spades"), // p1 split H1
      c("5", "hearts"), // p1 split H2
    ]);

    state = (
      await tickInput(state, 3, T0 - 1_000, [
        {
          playerId: "p1",
          data: {
            action: "place_bets",
            tableId: "table_1",
            seatIndices: [0],
            amount: 50,
            sideBets: { pair: 10, twentyOnePlusThree: 0 },
            actionGuard: guardOf(state, "placeBets", 0),
          },
        },
      ])
    ).state;
    state = (
      await tickInput(state, 4, T0, [
        {
          playerId: "p2",
          data: {
            action: "place_bets",
            tableId: "table_1",
            seatIndices: [2],
            amount: 50,
            sideBets: { pair: 10, twentyOnePlusThree: 0 },
            actionGuard: guardOf(state, "placeBets", 2),
          },
        },
      ])
    ).state;

    assert.equal(state.phase, "playing");
    assert.equal(state.currentTurnSeatIndex, 2);

    state = await sendTurn(state, 5, T0 + 2_000, "p2", "split", 2);
    assert.equal(state.seats[2].originalSeatIndex, 2);
    assert.equal(state.seats[3].originalSeatIndex, 2);

    state = await sendTurn(state, 6, T0 + 4_000, "p2", "stand", 2);
    state = await sendTurn(state, 7, T0 + 6_000, "p2", "stand", 3);
    assert.equal(state.currentTurnSeatIndex, 0);

    state = await sendTurn(state, 8, T0 + 8_000, "p1", "split", 0);
    assert.equal(state.phase, "playing");
    assert.equal(state.currentTurnSeatIndex, 0);
    assert.equal(state.seats[0].originalSeatIndex, 0);
    assert.equal(state.seats[1].originalSeatIndex, 0);
    assert.equal(state.seats[3].playerId, "p2");
    assert.equal(state.seats[4].playerId, "p2");
    assert.equal(state.seats[3].originalSeatIndex, 3);
    assert.equal(state.seats[4].originalSeatIndex, 3);
  });
});
