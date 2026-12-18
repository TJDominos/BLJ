import React from 'react';
import { motion } from 'motion/react';
import { cn } from '@/lib/utils';
import {
  CHIP_VISUAL_SPECS,
  computeChipStacks,
  formatChipAmount,
  type ChipDenomination,
} from '@/utils/chipBreakdown';

export interface CasinoChipStackProps {
  amount: number;
  isDoubled?: boolean;
  isBonusCurrency?: boolean;
  isPreview?: boolean;
  isSecretBet?: boolean;
  settlementNet?: number | null;
  settlementPayout?: number;
  compact?: boolean;
  className?: string;
}

const BONUS_CHIP_SPEC = {
  bodyColor: '#4f46e5',
  rimColor: '#312e81',
  edgeSpotColor: '#c7d2fe',
  textColor: '#eef2ff',
};

const SECRET_CHIP_SPEC = {
  bodyColor: '#92400e',
  rimColor: '#451a03',
  edgeSpotColor: '#fcd34d',
  textColor: '#fef3c7',
};

function CasinoChipDisc({
  denomination,
  isTopDisc,
  isBonusCurrency,
  isSecret,
  compact,
}: {
  denomination: ChipDenomination;
  isTopDisc: boolean;
  isBonusCurrency?: boolean;
  isSecret?: boolean;
  compact?: boolean;
}) {
  const baseSpec = CHIP_VISUAL_SPECS[denomination];
  const spec = isSecret ? SECRET_CHIP_SPEC : isBonusCurrency ? BONUS_CHIP_SPEC : baseSpec;
  const label = isSecret ? '?' : baseSpec.label;

  return (
    <svg
      viewBox="0 0 36 22"
      aria-hidden="true"
      className={cn(
        'block shrink-0 drop-shadow-[0_2px_2px_rgba(0,0,0,0.65)]',
        compact ? 'w-[22px] h-[14px] sm:w-[26px] sm:h-[16px]' : 'w-[25px] h-[15px] sm:w-[29px] sm:h-[18px]'
      )}
    >
      {/* 3D lower rim extrusion */}
      <ellipse cx="18" cy="13.5" rx="16" ry="7.5" fill={spec.rimColor} />
      {/* Rim edge-spot stripes */}
      <rect x="6" y="12" width="3.5" height="4.5" rx="1" fill={spec.edgeSpotColor} opacity="0.88" />
      <rect x="16.25" y="15.5" width="3.5" height="4.8" rx="1" fill={spec.edgeSpotColor} opacity="0.92" />
      <rect x="26.5" y="12" width="3.5" height="4.5" rx="1" fill={spec.edgeSpotColor} opacity="0.88" />
      {/* Top face of chip */}
      <ellipse cx="18" cy="9.5" rx="16" ry="7.5" fill={spec.bodyColor} stroke={spec.rimColor} strokeWidth="0.9" />
      {/* Top edge spots */}
      <ellipse cx="5.2" cy="9.5" rx="2.1" ry="1.1" fill={spec.edgeSpotColor} />
      <ellipse cx="30.8" cy="9.5" rx="2.1" ry="1.1" fill={spec.edgeSpotColor} />
      <ellipse cx="18" cy="3.1" rx="2.3" ry="1.0" fill={spec.edgeSpotColor} />
      <ellipse cx="18" cy="15.9" rx="2.3" ry="1.0" fill={spec.edgeSpotColor} />
      {/* Inner recessed medallion ring */}
      <ellipse
        cx="18"
        cy="9.5"
        rx="10.2"
        ry="4.7"
        fill="none"
        stroke={spec.edgeSpotColor}
        strokeWidth="0.9"
        strokeDasharray="2.5 1.8"
        opacity="0.72"
      />
      {isTopDisc && (
        <text
          x="18"
          y="11.4"
          textAnchor="middle"
          fill={spec.textColor}
          fontSize={label.length >= 3 ? '6.6' : '7.5'}
          fontWeight="800"
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
        >
          {label}
        </text>
      )}
    </svg>
  );
}

export function CasinoChipStack({
  amount,
  isDoubled = false,
  isBonusCurrency = false,
  isPreview = false,
  isSecretBet = false,
  settlementNet = null,
  settlementPayout = 0,
  compact = false,
  className,
}: CasinoChipStackProps) {
  const layout = isSecretBet
    ? {
        totalAmount: 0,
        columns: [{ chips: [100, 100, 100] as ChipDenomination[], isRaisedStack: false }],
        totalDiscs: 3,
        hasOverflowPlus: false,
      }
    : computeChipStacks(amount, { isDoubled, maxChipsPerColumn: compact ? 5 : 6 });

  if (!isSecretBet && layout.columns.length === 0) {
    return null;
  }

  const stackStepPx = compact ? 3.5 : 4;
  const formattedBet = formatChipAmount(amount);
  const formattedPayout = formatChipAmount(settlementPayout);
  const isWin = typeof settlementNet === 'number' && settlementNet > 0;
  const isLoss = typeof settlementNet === 'number' && settlementNet < 0;

  return (
    <motion.div
      data-testid="seat-chip-stack"
      data-chip-amount={isSecretBet ? 'sealed' : String(amount)}
      data-chip-doubled={isDoubled ? 'true' : 'false'}
      data-chip-preview={isPreview ? 'true' : 'false'}
      initial={{ scale: 0.72, y: 8, opacity: 0 }}
      animate={{ scale: 1, y: 0, opacity: isPreview ? 0.78 : 1 }}
      transition={{ type: 'spring', stiffness: 420, damping: 28 }}
      className={cn(
        'flex flex-col items-center justify-end pointer-events-none select-none',
        className
      )}
    >
      {/* Physical stacked chip columns resting on a subtle casino betting spot */}
      <div className="relative flex items-end justify-center gap-0.5 px-1.5 pt-0.5 pb-[2px]">
        <div
          className={cn(
            'absolute inset-x-0.5 bottom-0 h-[9px] rounded-full blur-[1px]',
            isPreview
              ? 'border border-dashed border-[#f5d97e]/55 bg-black/25'
              : 'bg-black/45 shadow-[0_2px_6px_rgba(0,0,0,0.75)]'
          )}
        />
        {layout.columns.map((col, colIdx) => {
          const stackHeight = (col.chips.length - 1) * stackStepPx + (compact ? 15 : 18);
          return (
            <motion.div
              key={`${colIdx}-${col.isRaisedStack ? 'raise' : 'base'}-${col.chips.length}`}
              initial={col.isRaisedStack ? { x: 14, y: -6, opacity: 0, scale: 0.8 } : { y: -4, opacity: 0.6 }}
              animate={{ x: 0, y: 0, opacity: 1, scale: 1 }}
              transition={{ type: 'spring', stiffness: 380, damping: 24, delay: col.isRaisedStack ? 0.06 : 0 }}
              style={{ height: `${stackHeight}px` }}
              className={cn(
                'relative flex items-end justify-center shrink-0',
                compact ? 'w-[22px] sm:w-[26px]' : 'w-[25px] sm:w-[29px]'
              )}
            >
              {col.chips.map((denom, discIdx) => (
                <div
                  key={discIdx}
                  style={{ bottom: `${discIdx * stackStepPx}px`, zIndex: discIdx + 1 }}
                  className="absolute left-1/2 -translate-x-1/2"
                >
                  <CasinoChipDisc
                    denomination={denom}
                    isTopDisc={discIdx === col.chips.length - 1}
                    isBonusCurrency={isBonusCurrency}
                    isSecret={isSecretBet}
                    compact={compact}
                  />
                </div>
              ))}
            </motion.div>
          );
        })}
        {isDoubled && (
          <span className="absolute -top-1.5 -right-2 z-20 px-1 py-[1px] rounded bg-amber-400 text-zinc-950 font-mono text-[8px] sm:text-[9px] font-black leading-none shadow-md border border-amber-200">
            2×
          </span>
        )}
      </div>

      {/* Crisp tabular wager readout anchored directly beneath the chip stack */}
      <div
        className={cn(
          'mt-0.5 flex items-center gap-1 px-2 py-[2px] rounded-md border backdrop-blur-md shadow-[0_3px_10px_rgba(0,0,0,0.65)] tabular-nums',
          isPreview
            ? 'bg-black/55 border-[#f5d97e]/45 text-[#f5d97e]'
            : isWin
            ? 'bg-emerald-950/90 border-emerald-400/70 text-emerald-100'
            : isLoss
            ? 'bg-zinc-950/85 border-rose-500/45 text-white/80'
            : isSecretBet
            ? 'bg-amber-950/90 border-amber-400/60 text-amber-200'
            : 'bg-zinc-950/85 border-[#d4af37]/50 text-[#fef3c7]'
        )}
      >
        <span className="text-[10px] sm:text-[11px] font-mono font-bold leading-none tracking-tight">
          {isSecretBet ? 'SEALED' : `${formattedBet}${layout.hasOverflowPlus ? '+' : ''}`}
        </span>
        {isPreview && (
          <span className="text-[8px] uppercase font-bold tracking-wider text-amber-300/80 leading-none">
            BET
          </span>
        )}
        {isWin && settlementPayout > 0 && (
          <span className="text-[10px] sm:text-[11px] font-mono font-extrabold text-emerald-400 leading-none">
            +{formattedPayout}
          </span>
        )}
      </div>
    </motion.div>
  );
}
