export type ChipDenomination = 500 | 100 | 25 | 5 | 1;

export interface ChipVisualSpec {
  denomination: ChipDenomination;
  label: string;
  bodyColor: string;
  rimColor: string;
  edgeSpotColor: string;
  textColor: string;
}

export const CHIP_VISUAL_SPECS: Record<ChipDenomination, ChipVisualSpec> = {
  500: {
    denomination: 500,
    label: '500',
    bodyColor: '#6d28d9',
    rimColor: '#4c1d95',
    edgeSpotColor: '#f5d97e',
    textColor: '#fef3c7',
  },
  100: {
    denomination: 100,
    label: '100',
    bodyColor: '#18181b',
    rimColor: '#09090b',
    edgeSpotColor: '#e5c158',
    textColor: '#f5d97e',
  },
  25: {
    denomination: 25,
    label: '25',
    bodyColor: '#047857',
    rimColor: '#064e3b',
    edgeSpotColor: '#f8fafc',
    textColor: '#ecfdf5',
  },
  5: {
    denomination: 5,
    label: '5',
    bodyColor: '#b91c1c',
    rimColor: '#7f1d1d',
    edgeSpotColor: '#fef2f2',
    textColor: '#ffffff',
  },
  1: {
    denomination: 1,
    label: '1',
    bodyColor: '#e2e8f0',
    rimColor: '#94a3b8',
    edgeSpotColor: '#1e3a8a',
    textColor: '#0f172a',
  },
};

export interface ChipColumn {
  chips: ChipDenomination[];
  isRaisedStack?: boolean;
}

export interface ChipStackLayout {
  totalAmount: number;
  columns: ChipColumn[];
  totalDiscs: number;
  hasOverflowPlus: boolean;
}

const DENOMS: ChipDenomination[] = [500, 100, 25, 5, 1];
const MAX_CHIPS_PER_COLUMN = 6;
const MAX_COLUMNS_SINGLE = 2;

function decomposeRawChips(rawAmount: number): ChipDenomination[] {
  const safe = Math.max(0, Math.round(rawAmount));
  if (safe <= 0) return [];

  const counts: Record<ChipDenomination, number> = { 500: 0, 100: 0, 25: 0, 5: 0, 1: 0 };
  let rem = safe;
  for (const d of DENOMS) {
    if (rem >= d) {
      counts[d] = Math.floor(rem / d);
      rem -= counts[d] * d;
    }
  }

  // Split a lone high-value chip into a richer tactile stack when exact single-chip amount >= 10
  const totalCount = DENOMS.reduce((acc, d) => acc + counts[d], 0);
  if (totalCount === 1) {
    if (counts[500] === 1) {
      counts[500] = 0;
      counts[100] = 5;
    } else if (counts[100] === 1) {
      counts[100] = 0;
      counts[25] = 4;
    } else if (counts[25] === 1) {
      counts[25] = 0;
      counts[5] = 5;
    }
  } else if (counts[500] === 2 && totalCount === 2) {
    counts[500] = 1;
    counts[100] = 5;
  }

  const ordered: ChipDenomination[] = [];
  for (const d of DENOMS) {
    for (let i = 0; i < counts[d]; i++) {
      ordered.push(d);
    }
  }
  return ordered;
}

function packIntoColumns(
  chips: ChipDenomination[],
  maxColumns: number,
  maxPerColumn: number,
  isRaisedStack = false
): { columns: ChipColumn[]; overflowed: boolean } {
  if (chips.length === 0) return { columns: [], overflowed: false };
  const maxTotal = maxColumns * maxPerColumn;
  const overflowed = chips.length > maxTotal;
  const visible = overflowed ? chips.slice(0, maxTotal) : chips;

  if (visible.length <= maxPerColumn || maxColumns === 1) {
    return {
      columns: [{ chips: visible, isRaisedStack }],
      overflowed,
    };
  }

  // Distribute across 2 balanced columns (highest denominations on bottom of primary column)
  const col1Size = Math.min(maxPerColumn, Math.ceil(visible.length / 2));
  const col1 = visible.slice(0, col1Size);
  const col2 = visible.slice(col1Size, col1Size + maxPerColumn);
  const columns: ChipColumn[] = [{ chips: col1, isRaisedStack }];
  if (col2.length > 0) {
    columns.push({ chips: col2, isRaisedStack });
  }
  return { columns, overflowed };
}

/**
 * Computes physical stacked casino chip columns for a wager amount.
 * When `isDoubled` is true, renders two side-by-side stacks (original wager + raised Double Down stack)
 * mirroring authentic casino Blackjack table presentation.
 */
export function computeChipStacks(
  amount: number,
  opts?: { isDoubled?: boolean; maxChipsPerColumn?: number }
): ChipStackLayout {
  const safeAmount = Number.isFinite(amount) ? Math.max(0, amount) : 0;
  if (safeAmount <= 0) {
    return { totalAmount: 0, columns: [], totalDiscs: 0, hasOverflowPlus: false };
  }

  const maxPerCol = Math.max(2, opts?.maxChipsPerColumn ?? MAX_CHIPS_PER_COLUMN);
  if (opts?.isDoubled && safeAmount >= 2) {
    const half = safeAmount / 2;
    const baseChips = decomposeRawChips(half);
    const primary = packIntoColumns(baseChips, 1, maxPerCol, false);
    const raised = packIntoColumns(baseChips, 1, maxPerCol, true);
    const columns = [...primary.columns, ...raised.columns];
    return {
      totalAmount: safeAmount,
      columns,
      totalDiscs: columns.reduce((acc, c) => acc + c.chips.length, 0),
      hasOverflowPlus: primary.overflowed || raised.overflowed,
    };
  }

  const chips = decomposeRawChips(safeAmount);
  const packed = packIntoColumns(chips, MAX_COLUMNS_SINGLE, maxPerCol, false);
  return {
    totalAmount: safeAmount,
    columns: packed.columns,
    totalDiscs: packed.columns.reduce((acc, c) => acc + c.chips.length, 0),
    hasOverflowPlus: packed.overflowed,
  };
}

export function formatChipAmount(amount: number): string {
  if (!Number.isFinite(amount)) return '0';
  return amount % 1 !== 0 ? amount.toFixed(2) : Math.round(amount).toLocaleString();
}
