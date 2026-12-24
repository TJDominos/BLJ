import { sendRandseedRoomActionConfirmed } from '../../lib/randseedRuntime';
import { recordHumanBlackjackAction } from '../../lib/randseedAgentBridge';
import { saveClientPersistedAccount } from './localPreviewAccountCache';
import { getLocalTodayDayKey, type ActionOutcome, type GameStore } from './storeTypes';

type SetFn = (
  partial: Partial<GameStore> | ((state: GameStore) => Partial<GameStore>)
) => void;
type GetFn = () => GameStore;

export function createWalletActions(
  set: SetFn,
  get: GetFn,
  inFlightPromises: Map<string, Promise<ActionOutcome>>
) {
  return {
    buyInTableChips: async (tableId: string, amount: number): Promise<ActionOutcome> => {
      const safeAmt = Math.round(Number(amount) || 0);
      if (safeAmt <= 0) {
        return { ok: false, code: 'INVALID_AMOUNT', error: 'Buy-in amount must be greater than 0.' };
      }
      const buyInLockKey = `table_buy_in:${tableId}`;
      const existing = inFlightPromises.get(buyInLockKey);
      if (existing) {
        return existing;
      }
      const promise = sendRandseedRoomActionConfirmed({
        action: 'table_buy_in',
        tableId,
        amount: safeAmt,
      })
        .then((res) => {
          if (res.ok) {
            recordHumanBlackjackAction({
              action: 'table_buy_in',
              tableId,
              amount: safeAmt,
            });
          }
          return res;
        })
        .finally(() => {
          inFlightPromises.delete(buyInLockKey);
        });
      inFlightPromises.set(buyInLockKey, promise);
      return promise;
    },

    unlockTableBalance: async (tableId: string): Promise<ActionOutcome> => {
      const unlockKey = `unlock_table_balance:${tableId}`;
      const existing = inFlightPromises.get(unlockKey);
      if (existing) {
        return existing;
      }
      const promise = sendRandseedRoomActionConfirmed({
        action: 'unlock_table_balance',
        tableId,
      }).finally(() => {
        inFlightPromises.delete(unlockKey);
      });
      inFlightPromises.set(unlockKey, promise);
      return promise;
    },

    refillGameCoins: async (tableId?: string): Promise<ActionOutcome> => {
      const claimDay = getLocalTodayDayKey();
      const claimLockKey = `claim_refill:${claimDay}`;
      const existing = inFlightPromises.get(claimLockKey);
      if (existing) {
        return existing;
      }
      const targetTableId = tableId || get().activeTableId || Object.keys(get().tables)[0];
      const promise = sendRandseedRoomActionConfirmed({
        action: 'claim_refill',
        claimDay,
        ...(targetTableId ? { tableId: targetTableId } : {}),
      })
        .then((res) => {
          if (res.ok || res.code === 'DAILY_CLAIM_ALREADY_USED') {
            const curUser = get().currentUser;
            set({ lastDailyClaimDay: claimDay });
            if (curUser) {
              saveClientPersistedAccount(curUser, get().gameRecords, claimDay);
            }
          }
          return res;
        })
        .finally(() => {
          inFlightPromises.delete(claimLockKey);
        });
      inFlightPromises.set(claimLockKey, promise);
      return promise;
    },

    buyGameCoins: async (itemId: string, requestId?: string): Promise<ActionOutcome> => {
      const cleanItemId = typeof itemId === 'string' ? itemId.trim() : '';
      const resolvedRequestId =
        typeof requestId === 'string' && requestId.trim()
          ? requestId.trim()
          : typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now().toString(16).padStart(12, '0').slice(-8)}-0000-4000-8000-${Math.random()
              .toString(16)
              .slice(2, 14)
              .padEnd(12, '0')}`;
      const buyLockKey = `buy_coins:${resolvedRequestId}`;
      const existing = inFlightPromises.get(buyLockKey);
      if (existing) {
        return existing;
      }
      const promise = sendRandseedRoomActionConfirmed({
        action: 'buy_coins',
        itemId: cleanItemId,
        requestId: resolvedRequestId,
      })
        .then((res) => {
          if (res.ok && res.purchaseStatus === 'FULFILLED') {
            const curUser = get().currentUser;
            if (curUser) {
              saveClientPersistedAccount(curUser, get().gameRecords, get().lastDailyClaimDay);
            }
          }
          return res;
        })
        .finally(() => {
          inFlightPromises.delete(buyLockKey);
        });
      inFlightPromises.set(buyLockKey, promise);
      return promise;
    },
  };
}
