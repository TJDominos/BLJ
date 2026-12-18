import React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Coins,
  Hand as HandIcon,
  Plus,
  Shield,
  Split as SplitIcon,
  Timer,
  TrendingUp,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import type {
  SeatActionCalloutContent,
  SeatActionTone,
} from '@/utils/seatActionCalloutFormatter';

export interface SeatActionCalloutProps {
  callout: SeatActionCalloutContent | null;
  actionKey?: string;
  className?: string;
  showPointer?: boolean;
  placement?: 'cards-lower' | 'pre-deal';
}

const TONE_STYLES: Record<
  SeatActionTone,
  { container: string; pointer: string; detail: string }
> = {
  gold: {
    container: 'bg-[#2a1f08]/95 border-[#f5d97e]/85 text-[#fef3c7] shadow-[0_6px_18px_rgba(245,217,126,0.28)]',
    pointer: 'border-t-[#f5d97e]/85',
    detail: 'text-[#fde68a]',
  },
  emerald: {
    container: 'bg-emerald-950/95 border-emerald-400/85 text-emerald-100 shadow-[0_6px_18px_rgba(16,185,129,0.32)]',
    pointer: 'border-t-emerald-400/85',
    detail: 'text-emerald-300',
  },
  crimson: {
    container: 'bg-rose-950/95 border-rose-400/85 text-rose-100 shadow-[0_6px_18px_rgba(244,63,94,0.28)]',
    pointer: 'border-t-rose-400/85',
    detail: 'text-rose-200',
  },
  amber: {
    container: 'bg-amber-950/95 border-amber-400/90 text-amber-100 shadow-[0_6px_18px_rgba(245,158,11,0.38)]',
    pointer: 'border-t-amber-400/90',
    detail: 'text-amber-300',
  },
  sky: {
    container: 'bg-sky-950/95 border-sky-400/85 text-sky-100 shadow-[0_6px_18px_rgba(56,189,248,0.3)]',
    pointer: 'border-t-sky-400/85',
    detail: 'text-sky-300',
  },
  violet: {
    container: 'bg-violet-950/95 border-violet-400/85 text-violet-100 shadow-[0_6px_18px_rgba(167,139,250,0.32)]',
    pointer: 'border-t-violet-400/85',
    detail: 'text-violet-300',
  },
  slate: {
    container: 'bg-zinc-900/95 border-zinc-400/75 text-zinc-100 shadow-[0_6px_16px_rgba(0,0,0,0.5)]',
    pointer: 'border-t-zinc-400/75',
    detail: 'text-zinc-300',
  },
};

function ActionGlyph({ kind }: { kind: SeatActionCalloutContent['kind'] }) {
  const cls = 'w-3 h-3 shrink-0';
  switch (kind) {
    case 'bet':
      return <Coins className={cls} />;
    case 'hit':
      return <Plus className={cls} />;
    case 'stand':
      return <HandIcon className={cls} />;
    case 'double':
      return <TrendingUp className={cls} />;
    case 'split':
      return <SplitIcon className={cls} />;
    case 'insurance':
      return <Shield className={cls} />;
    case 'timeout_stand':
      return <Timer className={cls} />;
    default:
      return null;
  }
}

export function SeatActionCallout({
  callout,
  actionKey,
  className,
  showPointer = true,
  placement,
}: SeatActionCalloutProps) {
  return (
    <div
      className={cn(
        'pointer-events-none select-none flex justify-center items-center z-[110]',
        className
      )}
    >
      <AnimatePresence mode="wait">
        {callout && (
          <motion.div
            key={actionKey || `${callout.kind}-${callout.label}`}
            data-testid="seat-action-callout"
            data-action-kind={callout.kind}
            data-callout-placement={placement}
            initial={{ opacity: 0, y: 6, scale: 0.82 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.9 }}
            transition={{ type: 'spring', stiffness: 460, damping: 28 }}
            className="relative flex flex-col items-center"
          >
            <div
              className={cn(
                'flex items-center gap-1 px-2 py-0.5 rounded-lg border backdrop-blur-md whitespace-nowrap',
                TONE_STYLES[callout.tone].container
              )}
            >
              <ActionGlyph kind={callout.kind} />
              <span className="text-[10px] sm:text-[11px] font-black uppercase tracking-wider leading-tight">
                {callout.label}
              </span>
              {callout.detail && (
                <span
                  className={cn(
                    'text-[10px] sm:text-[11px] font-mono font-bold leading-tight tabular-nums',
                    TONE_STYLES[callout.tone].detail
                  )}
                >
                  {callout.detail}
                </span>
              )}
            </div>
            {showPointer && (
              <div
                className={cn(
                  'w-0 h-0 border-l-[5px] border-l-transparent border-r-[5px] border-r-transparent border-t-[5px]',
                  TONE_STYLES[callout.tone].pointer
                )}
              />
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
