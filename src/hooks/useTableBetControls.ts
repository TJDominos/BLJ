import React, { useEffect, useRef } from 'react';
import type { Table, User } from '@/store/gameStore';
import {
  useUIStore,
  selectBetAmountStr,
  selectPairBetStr,
  selectPlayMode,
  selectPlus3BetStr,
  selectSideBetsEnabled,
} from '@/store/uiStore';
import { soundManager } from '@/lib/sounds';

export interface TableBetControlsOptions {
  table: Table | undefined;
  currentUser: User | null;
  isTournament: boolean;
  isPrivateSession: boolean;
  myUserBal: number;
  mySeats: number[];
}

export function useTableBetControls({
  table,
  currentUser,
  isTournament,
  isPrivateSession,
  myUserBal,
  mySeats,
}: TableBetControlsOptions) {
  const uiStore = useUIStore();
  const betAmountStr = useUIStore(selectBetAmountStr);
  const sideBetsEnabled = useUIStore(selectSideBetsEnabled);
  const pairBetStr = useUIStore(selectPairBetStr);
  const plus3BetStr = useUIStore(selectPlus3BetStr);
  const playMode = useUIStore(selectPlayMode);
  const prevTableIdRef = useRef<string | undefined>(undefined);

  const defaultMinBet = isTournament
    ? table?.settings.tournament?.minBetChips || table?.settings.minBet || 50
    : table?.settings.minBet || 50;

  useEffect(() => {
    if (!table) return;
    if (prevTableIdRef.current !== table.id) {
      prevTableIdRef.current = table.id;
      uiStore.setBetAmountStr(defaultMinBet.toLocaleString('en-US'));
      return;
    }
    const latestBetStr = useUIStore.getState().betAmountStr;
    const current = parseFloat(latestBetStr.replace(/,/g, '')) || 0;
    if (current < defaultMinBet) {
      uiStore.setBetAmountStr(defaultMinBet.toLocaleString('en-US'));
    }
  }, [table?.id, defaultMinBet]);

  useEffect(() => {
    if (betAmountStr === '0' && defaultMinBet > 0) {
      uiStore.setBetAmountStr(defaultMinBet.toLocaleString('en-US'));
    }
  }, [betAmountStr, defaultMinBet]);

  const getEffectiveSteps = () => {
    if (!table || !currentUser) return { steps: [50], maxVal: 500, minVal: 50 };
    if (isTournament) {
      const playerBal =
        table.userBalances?.[currentUser.id]?.balance ??
        table.settings.tournament?.startingChips ??
        5000;
      const maxVal = Math.floor(playerBal);
      const minBet = table.settings.tournament?.minBetChips || table.settings.minBet || 50;
      const minVal = maxVal > 0 ? Math.min(minBet, maxVal) : minBet;
      const baseSteps = [
        minVal,
        minBet,
        minBet * 2,
        minBet * 5,
        minBet * 10,
        minBet * 20,
        minBet * 50,
        minBet * 100,
      ];
      let steps = Array.from(new Set(baseSteps))
        .filter((v) => v >= minVal && v < maxVal)
        .sort((a, b) => a - b);
      if (!steps.includes(maxVal) && maxVal > 0) steps.push(maxVal);
      if (steps.length === 0) steps = [minVal];
      return { steps, maxVal, minVal };
    }
    const playerBal = isPrivateSession
      ? myUserBal
      : table.userBalances?.[currentUser.id]?.balance ||
        (playMode === 'Bonus' ? currentUser.bonusBalance || 0 : currentUser.balance);
    const maxVal = Math.floor(Math.min(table.settings.maxBet, Math.max(0, playerBal)));
    const minBet = table.settings.minBet;
    const baseSteps = [
      minBet,
      minBet * 2,
      minBet * 5,
      minBet * 10,
      minBet * 20,
      minBet * 50,
      minBet * 100,
    ];
    let steps = baseSteps.filter((v) => v < maxVal);
    if (!steps.includes(maxVal) && maxVal > 0) steps.push(maxVal);
    if (steps.length === 0) steps = [minBet];
    return { steps, maxVal, minVal: minBet };
  };

  const handleMinus = () => {
    soundManager.playClick();
    const { steps, minVal } = getEffectiveSteps();
    const current = parseFloat(betAmountStr.replace(/,/g, '')) || (isTournament ? minVal : 0);
    const nextVal = [...steps].reverse().find((v) => v < current) ?? steps[0];
    uiStore.setBetAmountStr(nextVal.toLocaleString('en-US'));
  };

  const handlePlus = () => {
    soundManager.playClick();
    const { steps, maxVal } = getEffectiveSteps();
    const current = parseFloat(betAmountStr.replace(/,/g, '')) || 0;
    const nextVal = steps.find((v) => v > current) ?? maxVal;
    uiStore.setBetAmountStr(nextVal.toLocaleString('en-US'));
  };

  const handleBetBlur = () => {
    const { maxVal, minVal } = getEffectiveSteps();
    if (betAmountStr === '') {
      uiStore.setBetAmountStr(minVal.toString());
      return;
    }
    let current = parseFloat(betAmountStr.replace(/,/g, '')) || 0;
    if (current < minVal) current = minVal;
    if (current > maxVal) current = maxVal;
    uiStore.setBetAmountStr(current.toLocaleString('en-US'));
  };

  const handleBetChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    let val = e.target.value.replace(/\D/g, '');
    if (val.startsWith('0') && val.length > 1) val = val.replace(/^0+/, '');
    uiStore.setBetAmountStr(val);
  };

  const makeSideBetHandlers = (valStr: string, setter: (v: string) => void) => ({
    onMinus: () => {
      soundManager.playClick();
      const { steps } = getEffectiveSteps();
      const current = parseFloat(valStr.replace(/,/g, '')) || 0;
      const nextVal = [...steps].reverse().find((v) => v < current) ?? 0;
      setter(nextVal.toString());
    },
    onPlus: () => {
      soundManager.playClick();
      const { steps, maxVal } = getEffectiveSteps();
      const current = parseFloat(valStr.replace(/,/g, '')) || 0;
      const nextVal = steps.find((v) => v > current) ?? maxVal;
      setter(nextVal.toString());
    },
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
      let val = e.target.value.replace(/\D/g, '');
      if (val.startsWith('0') && val.length > 1) val = val.replace(/^0+/, '0');
      setter(val);
    },
    onBlur: () => {
      if (valStr === '') {
        setter('0');
        return;
      }
      const { maxVal } = getEffectiveSteps();
      let current = parseFloat(valStr.replace(/,/g, '')) || 0;
      if (current < 0) current = 0;
      if (current > maxVal) current = maxVal;
      setter(current.toString());
    },
  });

  const pairHandlers = makeSideBetHandlers(pairBetStr, uiStore.setPairBetStr);
  const plus3Handlers = makeSideBetHandlers(plus3BetStr, uiStore.setPlus3BetStr);

  const sideBetsTotalStr = sideBetsEnabled
    ? parseInt(pairBetStr.replace(/,/g, '') || '0', 10) +
      parseInt(plus3BetStr.replace(/,/g, '') || '0', 10)
    : 0;
  const myTotalBet =
    table?.status === 'playing'
      ? table.seats
          .filter((s) => s.userId === currentUser?.id && s.hand)
          .reduce((sum, s) => {
            const sideBetSum =
              (s.hand!.sideBets?.pair || 0) + (s.hand!.sideBets?.twentyOnePlusThree || 0);
            return sum + s.hand!.bet + sideBetSum;
          }, 0)
      : (parseInt(betAmountStr.replace(/,/g, '') || '0', 10) + sideBetsTotalStr) * mySeats.length;

  return {
    myTotalBet,
    handleMinus,
    handlePlus,
    handleBetBlur,
    handleBetChange,
    pairHandlers,
    plus3Handlers,
  };
}
