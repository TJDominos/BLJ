import React, { useEffect, useRef, useState } from 'react';
import { Loader2, Minus, Plus } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Table, canSubmitRoomAction, useGameStore } from '@/store/gameStore';

interface DealControlHUDProps {
  table: Table;
  mySeats: number[];
  betAmountStr: string;
  onBetChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onBetBlur: () => void;
  onMinus: () => void;
  onPlus: () => void;
  
  sideBetsEnabled: boolean;
  pairBetStr: string;
  onPairChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onPairBlur: () => void;
  onPairMinus: () => void;
  onPairPlus: () => void;

  plus3BetStr: string;
  onPlus3Change: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onPlus3Blur: () => void;
  onPlus3Minus: () => void;
  onPlus3Plus: () => void;

  onDeal: () => void;
  isDealing?: boolean;
  dealCountdown: number | null;
  isTournament: boolean;
  onSideBetsToggle: () => void;
  autoDeal?: boolean;
  onAutoDealToggle?: () => void;
  className?: string;
}

export function DealControlHUD({
  table,
  mySeats,
  betAmountStr,
  onBetChange,
  onBetBlur,
  onMinus,
  onPlus,
  sideBetsEnabled,
  pairBetStr,
  onPairChange,
  onPairBlur,
  onPairMinus,
  onPairPlus,
  plus3BetStr,
  onPlus3Change,
  onPlus3Blur,
  onPlus3Minus,
  onPlus3Plus,
  onDeal,
  isDealing = false,
  dealCountdown,
  isTournament,
  onSideBetsToggle,
  autoDeal = false,
  onAutoDealToggle,
  className
}: DealControlHUDProps) {

  const isRoomReady = useGameStore(canSubmitRoomAction);
  const roomEpoch = useGameStore((s) => s.roomEpoch);
  const isAnySeatNotReady = mySeats.some(sIdx => !table.seats[sIdx]?.isReady);
  const dealStepKey = `${roomEpoch}:${table.id}:${table.roundsPlayed ?? 0}:${table.status}:${mySeats.join(',')}:${isAnySeatNotReady ? 'unready' : 'ready'}`;

  const lockedDealKeyRef = useRef<string | null>(null);
  const [lockedDealKey, setLockedDealKey] = useState<string | null>(null);
  const prevIsDealingRef = useRef<boolean>(isDealing);

  useEffect(() => {
    if (lockedDealKey && lockedDealKey !== dealStepKey) {
      lockedDealKeyRef.current = null;
      setLockedDealKey(null);
    }
  }, [dealStepKey, lockedDealKey]);

  useEffect(() => {
    lockedDealKeyRef.current = null;
    setLockedDealKey(null);
  }, [roomEpoch]);

  useEffect(() => {
    // If parent finished dealing attempt and seat is still unready (e.g. validation modal or rejected bet), unlock
    if (prevIsDealingRef.current && !isDealing && isAnySeatNotReady) {
      lockedDealKeyRef.current = null;
      setLockedDealKey(null);
    }
    prevIsDealingRef.current = isDealing;
  }, [isDealing, isAnySeatNotReady]);

  const effectiveIsDealing =
    isDealing ||
    (mySeats.length > 0 &&
      (lockedDealKeyRef.current === dealStepKey || lockedDealKey === dealStepKey));
  const controlsDisabled = effectiveIsDealing || !isRoomReady;

  const handleDealClick = () => {
    if (controlsDisabled) return;
    if (mySeats.length === 0) {
      onDeal();
      return;
    }
    if (!isAnySeatNotReady) return;
    if (lockedDealKeyRef.current === dealStepKey) return;
    lockedDealKeyRef.current = dealStepKey;
    setLockedDealKey(dealStepKey);
    onDeal();
  };

  return (
    <div className={className || "absolute bottom-1 sm:bottom-4 md:-bottom-5 w-full flex flex-col items-center z-30 px-4 pointer-events-none"}>
      <div className="relative flex flex-col pointer-events-auto z-10 w-[92%] max-w-[360px] sm:max-w-none sm:w-auto drop-[0_10px_20px_rgba(0,0,0,0.6)]">
        <div 
          className="relative flex flex-row items-center border-[2px] border-[#6b4c2a] rounded-full bg-gradient-to-b from-[#eac574] via-[#d0a758] to-[#997027] p-1 md:p-2 [@media(max-height:760px)]:md:p-1.5 shadow-[inset_0_1px_1px_rgba(255,255,255,0.8),inset_0_-1px_2px_rgba(0,0,0,0.4)] max-w-full w-full sm:w-[460px] h-[44px] sm:h-[56px] [@media(max-height:760px)]:sm:h-[46px]"
        >
          <div className="absolute left-1 right-1 inset-y-1 bg-black/20 pointer-events-none rounded-full"></div>

          {/* Left Filigree */}
          <div className="flex w-5 sm:w-10 flex-shrink-0 items-center justify-center text-[#5c3e1b] opacity-80 z-10 mr-0.5 sm:mr-1">
            <svg viewBox="0 0 60 120" className="h-[1.35rem] sm:h-[2rem] w-auto">
                <path d="M60 0 C30 0 20 20 10 40 C0 55 0 65 10 80 C20 100 30 120 60 120 Z" fill="#d0a758" stroke="currentColor" strokeWidth="2" />
                <path d="M50 15 C30 15 25 30 30 40 C35 50 45 45 45 35" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"/>
                <path d="M55 45 C40 45 35 55 40 65 C45 75 55 70 55 60" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"/>
                <path d="M50 105 C30 105 25 90 30 80 C35 70 45 75 45 85" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"/>
            </svg>
          </div>

          <div className="flex-1 flex flex-row gap-1.5 sm:gap-2.5 items-center z-10 mx-auto justify-center w-full max-w-full px-1">
              {/* Bet Input Body */}
              <div className="flex flex-col justify-center items-center shrink">
                {isTournament && (
                  <span className="text-[8px] sm:text-[9px] text-[#ffc53d] font-bold uppercase tracking-wider mb-0.5 sm:mb-1 drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)]">Min Bet: {table.settings.tournament?.minBetChips || table.settings.minBet || 50}</span>
                )}
                <div className="flex items-center bg-gradient-to-b from-[#6e4620] to-[#513518] rounded-full w-[96px] sm:w-[136px] shrink-0 h-[32px] sm:h-[40px] [@media(max-height:760px)]:sm:h-[34px] p-0.5 sm:p-1 shadow-[inset_0_3px_5px_rgba(0,0,0,0.6),0_1px_1px_rgba(255,255,255,0.4)] border border-[#3a2510]">
                    <button 
                      type="button"
                      aria-label="Decrease bet"
                      disabled={controlsDisabled}
                      onClick={onMinus}
                      className="w-[26px] h-[26px] sm:w-[30px] sm:h-[30px] rounded-[6px] sm:rounded-[8px] bg-gradient-to-b from-[#bd945d] to-[#987241] flex justify-center items-center text-white/90 hover:text-white hover:from-[#cda36c] hover:to-[#a78150] active:scale-95 disabled:opacity-50 disabled:pointer-events-none transition-all shadow-[0_2px_4px_rgba(0,0,0,0.4),inset_0_1px_1px_rgba(255,255,255,0.3)] border border-[#836338] shrink-0 font-bold"
                    >
                      <Minus className="w-3 h-3 sm:w-4 sm:h-4" />
                    </button>
                    <input 
                        type="text"
                        aria-label="Bet amount"
                        disabled={controlsDisabled}
                        className="flex-1 bg-transparent border-none outline-none text-white font-black text-[12px] leading-[16px] sm:text-[16px] sm:leading-[22px] min-w-0 text-center px-0.5 drop-shadow-[0_2px_2px_rgba(0,0,0,0.8)] disabled:opacity-60"
                        value={betAmountStr}
                        onChange={onBetChange}
                        onBlur={onBetBlur}
                    />
                    <button 
                      type="button"
                      aria-label="Increase bet"
                      disabled={controlsDisabled}
                      onClick={onPlus}
                      className="w-[26px] h-[26px] sm:w-[30px] sm:h-[30px] rounded-[6px] sm:rounded-[8px] bg-gradient-to-b from-[#bd945d] to-[#987241] flex justify-center items-center text-white/90 hover:text-white hover:from-[#cda36c] hover:to-[#a78150] active:scale-95 disabled:opacity-50 disabled:pointer-events-none transition-all shadow-[0_2px_4px_rgba(0,0,0,0.4),inset_0_1px_1px_rgba(255,255,255,0.3)] border border-[#836338] shrink-0 font-bold"
                    >
                      <Plus className="w-3 h-3 sm:w-4 sm:h-4" />
                    </button>
                </div>
              </div>

              {/* SIDE Toggles */}
              <div className="flex flex-col items-center justify-center shrink-0">
                <span className="text-[8px] sm:text-[11px] text-white/90 font-black uppercase tracking-wider drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)] mb-0.5" style={{WebkitTextStroke: '0.5px rgba(0,0,0,0.5)'}}>Side</span>
                <button 
                  type="button"
                  aria-label="Toggle side bets"
                  aria-pressed={sideBetsEnabled}
                  disabled={controlsDisabled}
                  onClick={onSideBetsToggle}
                  className={cn("w-7 h-3.5 sm:w-11 sm:h-5 rounded-full p-0.5 transition-colors relative shadow-[inset_0_2px_4px_rgba(0,0,0,0.7)] border border-black/30 disabled:opacity-50 disabled:pointer-events-none", sideBetsEnabled ? "bg-[#32d5a4]" : "bg-[#454746]")}>
                    <div className={cn("w-2.5 h-2.5 sm:w-3.5 sm:h-3.5 rounded-full transition-transform shadow-md", sideBetsEnabled ? "bg-white translate-x-3.5 sm:translate-x-5" : "bg-[#c0c0c0] translate-x-0")} />
                </button>
              </div>

              {/* DEAL Button */}
              {(() => {
                if (!isAnySeatNotReady && mySeats.length > 0) {
                  return (
                    <div className="relative w-[64px] sm:w-[104px] h-[34px] sm:h-[40px] flex items-center justify-center">
                       <span className="text-white/75 font-bold text-[11px] sm:text-sm tracking-widest uppercase">
                         Ready
                       </span>
                    </div>
                  );
                }
                
                return (
                  <button 
                    type="button"
                    aria-label={dealCountdown !== null && dealCountdown > 0 ? `Deal (${dealCountdown}s)` : "Deal"}
                    onClick={handleDealClick}
                    disabled={controlsDisabled}
                    className={cn(
                      "relative overflow-hidden min-w-[66px] sm:min-w-[104px] h-[34px] sm:h-[40px] [@media(max-height:760px)]:sm:h-[34px] bg-gradient-to-b from-[#28a19b] to-[#126b6f] text-white rounded-[12px] sm:rounded-[18px] px-2 font-black tracking-widest text-[11px] sm:text-[15px] uppercase transition-all shadow-[inset_0_2px_2px_rgba(255,255,255,0.3),inset_0_-2px_4px_rgba(0,0,0,0.4),0_4px_8px_rgba(0,0,0,0.5)] border border-[#0d4f52] flex items-center justify-center shrink-0 group hover:from-[#2ebaba] hover:to-[#178287] disabled:opacity-75 disabled:pointer-events-none disabled:cursor-wait",
                      dealCountdown !== null && dealCountdown > 0 && !controlsDisabled ? "animate-pulse shadow-[0_0_15px_rgba(40,161,155,0.8)]" : "active:scale-95"
                    )}
                  >
                    {dealCountdown !== null && dealCountdown > 0 && !controlsDisabled && (
                       <div className="absolute inset-x-0 bottom-0 h-1 bg-white/20">
                         <div className="h-full bg-white transition-all duration-1000 ease-linear" style={{ width: `${Math.max(0, Math.min(100, (dealCountdown / (table.settings.actionTimeLimit || 15)) * 100))}%` }}></div>
                       </div>
                    )}
                    <span className="drop-shadow-[0_2px_2px_rgba(0,0,0,0.8)] z-10 leading-none flex items-center gap-1">
                      {effectiveIsDealing || (dealCountdown !== null && dealCountdown <= 0) ? (
                        <Loader2 className="w-3.5 h-3.5 sm:w-4 sm:h-4 animate-spin" />
                      ) : dealCountdown !== null ? (
                        dealCountdown
                      ) : (
                        "Deal"
                      )}
                    </span>
                    <div className="absolute inset-0 bg-white opacity-0 group-hover:opacity-20 transition-opacity"></div>
                  </button>
                );
              })()}

              {/* AUTO Toggle */}
              {onAutoDealToggle && (
                <div className="flex flex-col items-center justify-center shrink-0">
                  <span className="text-[8px] sm:text-[11px] text-white/90 font-black uppercase tracking-wider drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)] mb-0.5" style={{WebkitTextStroke: '0.5px rgba(0,0,0,0.5)'}}>Auto</span>
                  <button 
                    type="button"
                    aria-label="Toggle auto deal"
                    aria-pressed={autoDeal}
                    disabled={!isRoomReady}
                    onClick={onAutoDealToggle}
                    className={cn(
                      "w-4.5 h-4.5 sm:w-6 sm:h-6 rounded-full transition-all border border-[#836338] shrink-0 font-bold flex items-center justify-center disabled:opacity-50 disabled:pointer-events-none",
                      autoDeal
                        ? "bg-gradient-to-b from-[#987241] to-[#bd945d] scale-95 shadow-[inset_0_2px_4px_rgba(0,0,0,0.4)]"
                        : "bg-gradient-to-b from-[#bd945d] to-[#987241] hover:from-[#cda36c] hover:to-[#a78150] shadow-[0_2px_4px_rgba(0,0,0,0.4),inset_0_1px_1px_rgba(255,255,255,0.3)]"
                    )}
                  >
                    <div className={cn("w-1.5 h-1.5 sm:w-2 sm:h-2 rounded-full transition-colors", autoDeal ? "bg-[#32d5a4] shadow-[0_0_8px_rgba(50,213,164,0.8)]" : "bg-white/30")} />
                  </button>
                </div>
              )}
          </div>

          {/* Right Filigree */}
          <div className="flex w-5 sm:w-10 flex-shrink-0 items-center justify-center text-[#5c3e1b] opacity-80 z-10 ml-0.5 sm:ml-1 scale-x-[-1]">
             <svg viewBox="0 0 60 120" className="h-[1.35rem] sm:h-[2rem] w-auto">
                <path d="M60 0 C30 0 20 20 10 40 C0 55 0 65 10 80 C20 100 30 120 60 120 Z" fill="#d0a758" stroke="currentColor" strokeWidth="2" />
                <path d="M50 15 C30 15 25 30 30 40 C35 50 45 45 45 35" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"/>
                <path d="M55 45 C40 45 35 55 40 65 C45 75 55 70 55 60" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"/>
                <path d="M50 105 C30 105 25 90 30 80 C35 70 45 75 45 85" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"/>
            </svg>
          </div>
        </div>

        {sideBetsEnabled && (
          <div className="bg-gradient-to-b from-[#2b1c0e] to-[#1a1005] border border-t-0 border-[#513518] rounded-b-2xl pb-1.5 sm:pb-2.5 [@media(max-height:760px)]:sm:pb-1.5 shadow-[0_10px_20px_rgba(0,0,0,0.6)] flex flex-row gap-2 sm:gap-4 justify-center items-center z-0 relative w-[88%] max-w-[320px] sm:max-w-[360px] mx-auto -mt-5 sm:-mt-6 [@media(max-height:760px)]:sm:-mt-5">
              <div className="absolute inset-0 bg-black/20 pointer-events-none rounded-b-2xl"></div>
              
              <div className="flex flex-col gap-0.5 items-center pt-6 sm:pt-7 [@media(max-height:760px)]:sm:pt-5.5 w-full">
                <div className="flex flex-row justify-center gap-3 sm:gap-6 w-full">
                  <div className="flex flex-col gap-0.5 items-center">
                    <span className="text-[9px] sm:text-[11px] [@media(max-height:760px)]:sm:text-[10px] text-[#eac574] font-bold tracking-wide text-center drop-shadow-md leading-none whitespace-nowrap">
                      Perfect Pair <span className="text-white/60 text-[8px] sm:text-[10px] font-mono">(25:1)</span>
                    </span>
                    <div className="flex items-center bg-gradient-to-b from-[#6e4620] to-[#513518] rounded-full w-[92px] sm:w-[124px] h-[30px] sm:h-[36px] [@media(max-height:760px)]:sm:h-[28px] p-0.5 sm:p-1 [@media(max-height:760px)]:sm:p-0.5 shadow-[inset_0_3px_5px_rgba(0,0,0,0.6)] border border-[#3a2510]">
                        <button 
                          type="button"
                          disabled={controlsDisabled}
                          onClick={onPairMinus}
                          className="flex w-[24px] h-[24px] sm:w-[28px] sm:h-[28px] [@media(max-height:760px)]:sm:w-[22px] [@media(max-height:760px)]:sm:h-[22px] rounded-full bg-gradient-to-b from-[#bd945d] to-[#987241] justify-center items-center text-white/90 hover:text-white hover:from-[#cda36c] hover:to-[#a78150] active:scale-95 disabled:opacity-50 disabled:pointer-events-none transition-all shadow-[0_2px_4px_rgba(0,0,0,0.4),inset_0_1px_1px_rgba(255,255,255,0.3)] border border-[#836338] shrink-0 font-bold"
                        >
                          <Minus className="w-2.5 h-2.5 sm:w-3.5 sm:h-3.5 [@media(max-height:760px)]:sm:w-3 [@media(max-height:760px)]:sm:h-3" />
                        </button>
                        <input 
                          type="text"
                          disabled={controlsDisabled}
                          className="flex-1 bg-transparent border-none outline-none text-white font-black text-[11px] sm:text-[13px] [@media(max-height:760px)]:sm:text-[12px] min-w-0 text-center px-0.5 drop-shadow-[0_2px_2px_rgba(0,0,0,0.8)] disabled:opacity-60"
                          value={pairBetStr}
                          onChange={onPairChange}
                          onBlur={onPairBlur}
                          placeholder="10"
                        />
                        <button 
                          type="button"
                          disabled={controlsDisabled}
                          onClick={onPairPlus}
                          className="flex w-[24px] h-[24px] sm:w-[28px] sm:h-[28px] [@media(max-height:760px)]:sm:w-[22px] [@media(max-height:760px)]:sm:h-[22px] rounded-full bg-gradient-to-b from-[#bd945d] to-[#987241] justify-center items-center text-white/90 hover:text-white hover:from-[#cda36c] hover:to-[#a78150] active:scale-95 disabled:opacity-50 disabled:pointer-events-none transition-all shadow-[0_2px_4px_rgba(0,0,0,0.4),inset_0_1px_1px_rgba(255,255,255,0.3)] border border-[#836338] shrink-0 font-bold"
                        >
                          <Plus className="w-2.5 h-2.5 sm:w-3.5 sm:h-3.5 [@media(max-height:760px)]:sm:w-3 [@media(max-height:760px)]:sm:h-3" />
                        </button>
                    </div>
                  </div>
                  
                  <div className="flex flex-col gap-0.5 items-center">
                    <span className="text-[9px] sm:text-[11px] [@media(max-height:760px)]:sm:text-[10px] text-[#eac574] font-bold tracking-wide text-center drop-shadow-md leading-none whitespace-nowrap">
                      21+3 <span className="text-white/60 text-[8px] sm:text-[10px] font-mono">(100:1)</span>
                    </span>
                    <div className="flex items-center bg-gradient-to-b from-[#6e4620] to-[#513518] rounded-full w-[92px] sm:w-[124px] h-[30px] sm:h-[36px] [@media(max-height:760px)]:sm:h-[28px] p-0.5 sm:p-1 [@media(max-height:760px)]:sm:p-0.5 shadow-[inset_0_3px_5px_rgba(0,0,0,0.6)] border border-[#3a2510]">
                        <button 
                          type="button"
                          disabled={controlsDisabled}
                          onClick={onPlus3Minus}
                          className="flex w-[24px] h-[24px] sm:w-[28px] sm:h-[28px] [@media(max-height:760px)]:sm:w-[22px] [@media(max-height:760px)]:sm:h-[22px] rounded-full bg-gradient-to-b from-[#bd945d] to-[#987241] justify-center items-center text-white/90 hover:text-white hover:from-[#cda36c] hover:to-[#a78150] active:scale-95 disabled:opacity-50 disabled:pointer-events-none transition-all shadow-[0_2px_4px_rgba(0,0,0,0.4),inset_0_1px_1px_rgba(255,255,255,0.3)] border border-[#836338] shrink-0 font-bold"
                        >
                          <Minus className="w-2.5 h-2.5 sm:w-3.5 sm:h-3.5 [@media(max-height:760px)]:sm:w-3 [@media(max-height:760px)]:sm:h-3" />
                        </button>
                        <input 
                          type="text"
                          disabled={controlsDisabled}
                          className="flex-1 bg-transparent border-none outline-none text-white font-black text-[11px] sm:text-[13px] [@media(max-height:760px)]:sm:text-[12px] min-w-0 text-center px-0.5 drop-shadow-[0_2px_2px_rgba(0,0,0,0.8)] disabled:opacity-60"
                          value={plus3BetStr}
                          onChange={onPlus3Change}
                          onBlur={onPlus3Blur}
                          placeholder="10"
                        />
                        <button 
                          type="button"
                          disabled={controlsDisabled}
                          onClick={onPlus3Plus}
                          className="flex w-[24px] h-[24px] sm:w-[28px] sm:h-[28px] [@media(max-height:760px)]:sm:w-[22px] [@media(max-height:760px)]:sm:h-[22px] rounded-full bg-gradient-to-b from-[#bd945d] to-[#987241] justify-center items-center text-white/90 hover:text-white hover:from-[#cda36c] hover:to-[#a78150] active:scale-95 disabled:opacity-50 disabled:pointer-events-none transition-all shadow-[0_2px_4px_rgba(0,0,0,0.4),inset_0_1px_1px_rgba(255,255,255,0.3)] border border-[#836338] shrink-0 font-bold"
                        >
                          <Plus className="w-2.5 h-2.5 sm:w-3.5 sm:h-3.5 [@media(max-height:760px)]:sm:w-3 [@media(max-height:760px)]:sm:h-3" />
                        </button>
                    </div>
                  </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
