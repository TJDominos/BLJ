import { gameRules } from '../config/gameRules';
import type { CardSuit, CardValue, PlayingCard } from '../store/gameStore';
import {
  ChaCha20Rng,
  deriveSeedHex,
  isValidSeedHex,
  type ChaCha20State,
} from '@randseed/server-sdk';

const SUITS: CardSuit[] = ['hearts', 'diamonds', 'clubs', 'spades'];
const VALUES: CardValue[] = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];

const DEFAULT_FALLBACK_ROOT_SEED_HEX = '0'.repeat(64);

export function buildOrderedShoe(numDecks = gameRules.deckCount): PlayingCard[] {
  const deck: PlayingCard[] = [];
  for (let d = 0; d < numDecks; d++) {
    for (const suit of SUITS) {
      for (const value of VALUES) {
        deck.push({ suit, value });
      }
    }
  }
  return deck;
}

/**
 * Uses @randseed/server-sdk VRF ChaCha20Rng unbiased Fisher-Yates shuffle
 * (`rng.shuffle` -> `nextBounded(i + 1)`) to generate an authoritative shoe.
 */
export function shuffleShoeWithVrfRng(
  rng: ChaCha20Rng,
  numDecks = gameRules.deckCount
): PlayingCard[] {
  const deck = buildOrderedShoe(numDecks);
  return rng.shuffle(deck);
}

export function createVrfShoe(
  seedOrRng: string | Uint8Array | ChaCha20Rng,
  numDecks = gameRules.deckCount,
  ...domains: string[]
): { deck: PlayingCard[]; rngState: ChaCha20State } {
  let rng: ChaCha20Rng;
  if (seedOrRng instanceof ChaCha20Rng) {
    rng = seedOrRng;
  } else if (typeof seedOrRng === 'string') {
    const normalizedSeedHex = isValidSeedHex(seedOrRng)
      ? seedOrRng
      : deriveSeedHex(DEFAULT_FALLBACK_ROOT_SEED_HEX, 'shoe-seed', seedOrRng);
    rng =
      domains.length > 0
        ? ChaCha20Rng.fromDerived(normalizedSeedHex, ...domains)
        : new ChaCha20Rng(normalizedSeedHex);
  } else {
    rng =
      domains.length > 0
        ? ChaCha20Rng.fromDerived(seedOrRng, ...domains)
        : new ChaCha20Rng(seedOrRng);
  }

  const deck = shuffleShoeWithVrfRng(rng, numDecks);
  return {
    deck,
    rngState: rng.getState(),
  };
}

export function calculateHandScore(cards: PlayingCard[], includeHidden = false): number {
  let score = 0;
  let aces = 0;

  for (const card of cards) {
    if (card.isHidden && !includeHidden) continue;
    if (card.value === 'A') {
      aces += 1;
      score += 11;
    } else if (['K', 'Q', 'J'].includes(card.value)) {
      score += 10;
    } else {
      score += parseInt(card.value, 10);
    }
  }

  while (score > 21 && aces > 0) {
    score -= 10;
    aces -= 1;
  }

  return score;
}

export { calculateBaseRTP } from '../config/gameRules';
