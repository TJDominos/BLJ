import {
  getRandseedRoomSnapshot,
  isHostedRandseedPlatform,
  readyRandseedRoom,
  sendRandseedRoomActionConfirmed,
} from '../../lib/randseedRuntime';
import { formatActionRejectionCode } from '../../lib/randseed/actionErrorMessages';
import { extractActionGuardFromSnapshot } from '../../lib/randseed/actionGuardSnapshot';
import {
  invalidateRandseedAgentObservation,
  recordHumanBlackjackAction,
} from '../../lib/randseedAgentBridge';
import { isSendableRealPlayerName } from './playerNameResolver';
import { type ActionOutcome, type GameStore } from './storeTypes';
import { createWalletActions } from './walletActions';

type SetFn = (
  partial: Partial<GameStore> | ((state: GameStore) => Partial<GameStore>)
) => void;
type GetFn = () => GameStore;

export function createGameplayActions(set: SetFn, get: GetFn) {
  const inFlightTableStepPromises = new Map<string, Promise<ActionOutcome>>();
  const completedTableStepKeys = new Set<string>();

  const markTableStepCompleted = (stepKey: string, ttlMs = 4000) => {
    completedTableStepKeys.add(stepKey);
    setTimeout(() => {
      completedTableStepKeys.delete(stepKey);
    }, ttlMs);
  };

  const dispatchConfirmedOnlineAction = async (
    actionData: Record<string, any>
  ): Promise<ActionOutcome> => {
    return sendRandseedRoomActionConfirmed(actionData);
  };

  const dispatchTurnStepAction = (
    tableId: string,
    seatIndex: number,
    actionData: Record<string, any>
  ): Promise<ActionOutcome> => {
    const t = get().tables[tableId];
    const seat = t?.seats?.[seatIndex];
    const hand = seat?.hand;
    const cardsSig = (hand?.cards ?? []).map((c) => `${c.value}${c.suit}`).join(',');
    const turnStepKey = `turn:${tableId}:${t?.roundsPlayed ?? 0}:${t?.seats?.length ?? 0}:${seatIndex}:${hand?.cards?.length ?? 0}:${cardsSig}:${hand?.status ?? ''}:${hand?.insuranceBet ?? 0}`;

    if (completedTableStepKeys.has(turnStepKey)) {
      return Promise.resolve({ ok: true });
    }
    const existing = inFlightTableStepPromises.get(turnStepKey);
    if (existing) {
      return existing;
    }
    const promise = dispatchConfirmedOnlineAction(actionData)
      .then((res) => {
        if (res.ok) {
          markTableStepCompleted(turnStepKey, 4500);
        }
        return res;
      })
      .finally(() => {
        inFlightTableStepPromises.delete(turnStepKey);
      });
    inFlightTableStepPromises.set(turnStepKey, promise);
    return promise;
  };

  return {
    ...createWalletActions(set, get, inFlightTableStepPromises),

    joinTable: async (
      tableId: string,
      seatIndex: number,
      _currency: 'Gcoin' | 'Bonus' = 'Gcoin',
      buyInAmount?: number,
      seatRole?: 'human' | 'agent'
    ): Promise<ActionOutcome> => {
      const user = get().currentUser;
      if (!user) {
        return {
          ok: false,
          code: 'NO_USER',
          error: 'Player session is not ready yet. Please wait a moment and try again.',
        };
      }

      const currentTargetSeat = get().tables[tableId]?.seats?.[seatIndex];
      if (currentTargetSeat && currentTargetSeat.userId === user.id && !currentTargetSeat.isSplitHand) {
        set({ activeTableId: tableId });
        return { ok: true };
      }

      const tableSeatOpKey = `seat_op:${tableId}:${seatRole || 'human'}`;
      const existing = inFlightTableStepPromises.get(tableSeatOpKey);
      if (existing) {
        return existing;
      }

      const includeLocalProfile =
        !isHostedRandseedPlatform() && isSendableRealPlayerName(user.name, user.id);
      const safeName = includeLocalProfile ? user.name.trim().slice(0, 120) : undefined;
      const safeAvatar =
        includeLocalProfile &&
        typeof user.avatar === 'string' &&
        user.avatar.length > 0 &&
        user.avatar.length <= 4096
          ? user.avatar
          : undefined;
      const safeBuyIn =
        typeof buyInAmount === 'number' && Number.isFinite(buyInAmount) && buyInAmount > 0
          ? Math.round(buyInAmount)
          : undefined;

      const joinPayload: Record<string, any> = {
        action: 'join_seat',
        tableId,
        seatIndex,
        ...(safeName ? { playerName: safeName } : {}),
        ...(safeAvatar ? { playerAvatar: safeAvatar } : {}),
        ...(safeBuyIn !== undefined ? { buyInAmount: safeBuyIn } : {}),
        ...(seatRole === 'agent' ? { seatRole: 'agent' } : {}),
      };
      const sitActionGuard = extractActionGuardFromSnapshot(
        getRandseedRoomSnapshot(),
        joinPayload,
        user.id
      );
      if (sitActionGuard) {
        joinPayload.actionGuard = sitActionGuard;
      } else {
        return {
          ok: false,
          code: 'ACTION_PRECONDITION_FAILED',
          error: formatActionRejectionCode('ACTION_PRECONDITION_FAILED'),
        };
      }

      const promise = dispatchConfirmedOnlineAction(joinPayload)
        .then((res) => {
          if (res.ok) {
            set({ activeTableId: tableId });
            recordHumanBlackjackAction({
              action: 'join_seat',
              tableId,
              seatIndex,
              ...(safeBuyIn !== undefined ? { buyInAmount: safeBuyIn } : {}),
            });
          }
          return res;
        })
        .finally(() => {
          inFlightTableStepPromises.delete(tableSeatOpKey);
        });

      inFlightTableStepPromises.set(tableSeatOpKey, promise);
      return promise;
    },

    observeTable: (tableId: string) => {
      const user = get().currentUser;
      if (!user) return;
      set({ activeTableId: tableId });
      invalidateRandseedAgentObservation();
    },

    leaveTable: async (
      tableId: string,
      seatIndex?: number | number[]
    ): Promise<ActionOutcome> => {
      const user = get().currentUser;
      if (!user) {
        return { ok: false, code: 'NO_USER', error: 'Player session is not ready.' };
      }

      const tableSeatOpKey = `seat_op:${tableId}:human`;
      const existing = inFlightTableStepPromises.get(tableSeatOpKey);
      if (existing) {
        return existing;
      }

      const promise = (async (): Promise<ActionOutcome> => {
        if (Array.isArray(seatIndex)) {
          const res = await dispatchConfirmedOnlineAction({
            action: 'leave_seat',
            tableId,
            seatIndices: seatIndex,
          });
          if (res.ok) {
            recordHumanBlackjackAction({ action: 'leave_seat', tableId });
          }
          return res;
        }
        if (seatIndex !== undefined) {
          const res = await dispatchConfirmedOnlineAction({
            action: 'leave_seat',
            tableId,
            seatIndex,
          });
          if (res.ok) {
            recordHumanBlackjackAction({ action: 'leave_seat', tableId, seatIndex });
          }
          return res;
        }
        const res = await dispatchConfirmedOnlineAction({
          action: 'leave_seat',
          tableId,
        });
        if (res.ok) {
          set({ activeTableId: null });
          recordHumanBlackjackAction({ action: 'leave_seat', tableId });
        }
        return res;
      })().finally(() => {
        inFlightTableStepPromises.delete(tableSeatOpKey);
      });

      inFlightTableStepPromises.set(tableSeatOpKey, promise);
      return promise;
    },

    placeBet: async (
      tableId: string,
      seatIndex: number,
      amount: number,
      sideBets?: { pair: number; twentyOnePlusThree: number },
      seatRole?: 'human' | 'agent'
    ): Promise<ActionOutcome> => {
      return get().placeBets(tableId, [seatIndex], amount, sideBets, seatRole);
    },

    placeBets: async (
      tableId: string,
      seatIndices: number[],
      amount: number,
      sideBets?: { pair: number; twentyOnePlusThree: number },
      seatRole?: 'human' | 'agent'
    ): Promise<ActionOutcome> => {
      const t = get().tables[tableId];
      const sortedSeats = [...seatIndices].sort((a, b) => a - b).join(',');
      const dealStepKey = `deal:${tableId}:${t?.roundsPlayed ?? 0}:${t?.status ?? 'waiting'}:${sortedSeats}:${seatRole || 'human'}`;
      if (completedTableStepKeys.has(dealStepKey)) {
        return { ok: true };
      }
      const existing = inFlightTableStepPromises.get(dealStepKey);
      if (existing) {
        return existing;
      }
      const dealPayload: Record<string, any> = {
        action: 'place_bets',
        tableId,
        seatIndices,
        amount,
        sideBets: {
          pair: sideBets?.pair || 0,
          twentyOnePlusThree: sideBets?.twentyOnePlusThree || 0,
        },
        pairBet: sideBets?.pair || 0,
        plus3Bet: sideBets?.twentyOnePlusThree || 0,
        ...(seatRole === 'agent' ? { seatRole: 'agent' } : {}),
      };
      const orderSnapshot = getRandseedRoomSnapshot();
      const dealActionGuard = extractActionGuardFromSnapshot(
        orderSnapshot,
        dealPayload,
        get().currentUser?.id
      );
      if (dealActionGuard) {
        dealPayload.actionGuard = dealActionGuard;
      } else {
        return {
          ok: false,
          code: 'ACTION_PRECONDITION_FAILED',
          error: formatActionRejectionCode('ACTION_PRECONDITION_FAILED'),
        };
      }

      const promise = dispatchConfirmedOnlineAction(dealPayload)
        .then((res) => {
          if (res.ok) {
            markTableStepCompleted(dealStepKey, 4000);
            recordHumanBlackjackAction({
              action: 'place_bet',
              tableId,
              seatIndex: seatIndices[0] ?? 0,
              amount,
              pairBet: sideBets?.pair || 0,
              plus3Bet: sideBets?.twentyOnePlusThree || 0,
            });
          }
          return res;
        })
        .finally(() => {
          inFlightTableStepPromises.delete(dealStepKey);
        });
      inFlightTableStepPromises.set(dealStepKey, promise);
      return promise;
    },

    startGame: async (tableId: string): Promise<ActionOutcome> => {
      const t = get().tables[tableId];
      const startKey = `start:${tableId}:${t?.roundsPlayed ?? 0}:${t?.status ?? 'waiting'}`;
      if (t?.status === 'playing' || completedTableStepKeys.has(startKey)) {
        return { ok: true };
      }
      const existing = inFlightTableStepPromises.get(startKey);
      if (existing) {
        return existing;
      }
      const promise = dispatchConfirmedOnlineAction({
        action: 'start_game',
        tableId,
      })
        .then((res) => {
          if (res.ok) {
            markTableStepCompleted(startKey, 4000);
            recordHumanBlackjackAction({ action: 'start_game', tableId });
          }
          return res;
        })
        .finally(() => {
          inFlightTableStepPromises.delete(startKey);
        });
      inFlightTableStepPromises.set(startKey, promise);
      return promise;
    },

    hit: async (tableId: string, seatIndex: number): Promise<ActionOutcome> => {
      const res = await dispatchTurnStepAction(tableId, seatIndex, {
        action: 'hit',
        tableId,
        seatIndex,
      });
      if (res.ok) {
        recordHumanBlackjackAction({ action: 'hit', tableId, seatIndex });
      }
      return res;
    },

    stand: async (tableId: string, seatIndex: number): Promise<ActionOutcome> => {
      const res = await dispatchTurnStepAction(tableId, seatIndex, {
        action: 'stand',
        tableId,
        seatIndex,
      });
      if (res.ok) {
        recordHumanBlackjackAction({ action: 'stand', tableId, seatIndex });
      }
      return res;
    },

    doubleDown: async (tableId: string, seatIndex: number): Promise<ActionOutcome> => {
      const res = await dispatchTurnStepAction(tableId, seatIndex, {
        action: 'double_down',
        tableId,
        seatIndex,
      });
      if (res.ok) {
        recordHumanBlackjackAction({ action: 'double_down', tableId, seatIndex });
      }
      return res;
    },

    split: async (tableId: string, seatIndex: number): Promise<ActionOutcome> => {
      const res = await dispatchTurnStepAction(tableId, seatIndex, {
        action: 'split',
        tableId,
        seatIndex,
      });
      if (res.ok) {
        recordHumanBlackjackAction({ action: 'split', tableId, seatIndex });
      }
      return res;
    },

    buyInsurance: async (tableId: string, seatIndex: number): Promise<ActionOutcome> => {
      const res = await dispatchTurnStepAction(tableId, seatIndex, {
        action: 'buy_insurance',
        tableId,
        seatIndex,
      });
      if (res.ok) {
        recordHumanBlackjackAction({ action: 'buy_insurance', tableId, seatIndex });
      }
      return res;
    },

    dealerPlay: async (tableId: string): Promise<ActionOutcome> => {
      if (tableId === 'table_1') {
        readyRandseedRoom().catch(() => {});
      }
      const res = await dispatchConfirmedOnlineAction({
        action: 'ready_next',
        tableId,
      });
      if (res.ok) {
        recordHumanBlackjackAction({ action: 'ready_next', tableId });
      }
      return res;
    },

    resolveGame: async (_tableId: string): Promise<void> => {
      // Handled authoritatively on the online room server
    },

    addGameRecord: (record: GameStore['gameRecords'][number]) => {
      set((state) => ({ gameRecords: [record, ...state.gameRecords] }));
    },
  };
}
