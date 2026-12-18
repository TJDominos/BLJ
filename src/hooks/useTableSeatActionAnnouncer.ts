import { useEffect, useRef, useState } from 'react';
import type { Table } from '@/types/blackjack';
import {
  formatSeatActionCallout,
  type SeatActionCalloutContent,
} from '@/utils/seatActionCalloutFormatter';
import { announceTableSeatAction, stopTableVoiceAnnouncements } from '@/lib/tableVoiceAnnouncer';
import { selectIsMuted, useUIStore } from '@/store/uiStore';

export interface ActiveSeatCalloutEntry {
  key: string;
  callout: SeatActionCalloutContent;
}

const STANDARD_CALLOUT_MS = 3400;
const CHIP_RAISE_CALLOUT_MS = 4200;

/**
 * Watches authoritative `seat.lastAction` updates across all seats on the table so every player
 * sharing the table sees live text callouts and hears synchronized spatial audio / voice cues.
 */
export function useTableSeatActionAnnouncer(
  table: Table
): Record<number, ActiveSeatCalloutEntry> {
  const isMuted = useUIStore(selectIsMuted);
  const [activeCallouts, setActiveCallouts] = useState<Record<number, ActiveSeatCalloutEntry>>({});
  const seenBySeatRef = useRef<Map<number, string>>(new Map());
  const timersBySeatRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());
  const hydratedTableIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (isMuted) {
      stopTableVoiceAnnouncements();
    }
  }, [isMuted]);

  useEffect(() => {
    const timers = timersBySeatRef.current;
    return () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      stopTableVoiceAnnouncements();
    };
  }, []);

  useEffect(() => {
    const seats = table.seats || [];
    const totalSeats = Math.max(1, seats.length);

    // On initial mount or table switch, seed already-present actions so we don't replay stale speech
    if (hydratedTableIdRef.current !== table.id) {
      hydratedTableIdRef.current = table.id;
      seenBySeatRef.current.clear();
      for (const t of timersBySeatRef.current.values()) clearTimeout(t);
      timersBySeatRef.current.clear();
      setActiveCallouts({});

      seats.forEach((seat, seatIdx) => {
        if (seat.userId && seat.lastAction) {
          seenBySeatRef.current.set(
            seatIdx,
            `${seat.userId}:${seat.lastAction.kind}:${seat.lastAction.seq}`
          );
        }
      });
      return;
    }

    const newlyTriggered: Array<{
      seatIdx: number;
      key: string;
      callout: SeatActionCalloutContent;
      pan: number;
    }> = [];

    seats.forEach((seat, seatIdx) => {
      if (!seat.userId || !seat.lastAction) {
        if (seenBySeatRef.current.has(seatIdx)) {
          seenBySeatRef.current.delete(seatIdx);
        }
        return;
      }

      const actionKey = `${seat.userId}:${seat.lastAction.kind}:${seat.lastAction.seq}`;
      const prevKey = seenBySeatRef.current.get(seatIdx);
      if (prevKey === actionKey) return;

      seenBySeatRef.current.set(seatIdx, actionKey);
      const formatted = formatSeatActionCallout(seat.lastAction, seat.name);
      if (!formatted) return;

      const pan = totalSeats > 1 ? (seatIdx / (totalSeats - 1)) * 2 - 1 : 0;
      newlyTriggered.push({ seatIdx, key: actionKey, callout: formatted, pan });
    });

    if (newlyTriggered.length === 0) return;

    setActiveCallouts((prev) => {
      const next = { ...prev };
      for (const item of newlyTriggered) {
        next[item.seatIdx] = { key: item.key, callout: item.callout };
      }
      return next;
    });

    for (const item of newlyTriggered) {
      const prevTimer = timersBySeatRef.current.get(item.seatIdx);
      if (prevTimer) clearTimeout(prevTimer);
      const ttl = item.callout.isChipAction ? CHIP_RAISE_CALLOUT_MS : STANDARD_CALLOUT_MS;
      const timer = setTimeout(() => {
        timersBySeatRef.current.delete(item.seatIdx);
        setActiveCallouts((prev) => {
          if (prev[item.seatIdx]?.key !== item.key) return prev;
          const next = { ...prev };
          delete next[item.seatIdx];
          return next;
        });
      }, ttl);
      timersBySeatRef.current.set(item.seatIdx, timer);
    }

    // Speak the latest action cleanly so simultaneous bets don't overlap speech queues
    const latest = newlyTriggered[newlyTriggered.length - 1];
    announceTableSeatAction(latest.callout, { pan: latest.pan, isMuted });
  }, [table.id, table.seats, isMuted]);

  return activeCallouts;
}
