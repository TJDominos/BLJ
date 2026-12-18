import { RoomClientError } from "@randseed/game-sdk";

export function formatRoomErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof RoomClientError) {
    switch (err.code) {
      case "GAME_ID_UNAVAILABLE":
        return "Platform Game ID is unavailable. Launch through RandSeed or configure VITE_RANDSEED_GAME_ID.";
      case "ROOM_SDK_UPGRADE_REQUIRED":
        return "Room SDK update required. Please refresh to load the latest version.";
      case "GAME_SCOPE_MISMATCH":
        return "Game scope mismatch with platform room allocation.";
      case "ROOM_SCOPE_CHANGED":
        return "Room scope changed during connection. Please reconnect.";
      case "ROOM_ACCESS_CHANGED":
        return "Your access to this room has changed. Please refresh or rejoin from the lobby.";
      case "ROOM_RELEASE_CHANGED":
        return "A new game version was released. Please refresh to load the latest build.";
      case "ROOM_START_TIMEOUT":
        return "The online room did not finish starting in time.";
      case "ROOM_AUTH_REFRESH_TIMEOUT":
        return "Session renewal timed out. Please refresh to reconnect.";
      case "ROOM_TIMEOUT":
        return "The room request timed out — waiting for table state to sync before acting again.";
      case "ACTION_RECEIPT_TIMEOUT":
        return "Action confirmation timed out — outcome is still pending on the server. Please wait for table sync rather than resubmitting.";
      case "CAPABILITY_UNAVAILABLE":
        return "Online room capability is unavailable on this host.";
      case "INVALID_GAME_STATE":
        return "Received an invalid game state from the room host.";
      case "INVALID_ROOM_RESPONSE":
        return "Received an invalid room protocol response.";
      case "ROOM_CONFLICT":
        return "Table state just updated. Please review the latest state before acting.";
      case "ROOM_RECOVERY_OPEN":
        return "The online room is recovering. Please wait a moment for the latest table state.";
      case "ROOM_UNAVAILABLE":
        return "The room service is temporarily unavailable. Please try again shortly.";
      case "ROOM_NOT_READY":
        return "The room is still initializing. Please wait a moment before acting.";
      case "ROOM_CONNECTION_FAILED":
      case "ROOM_DISCONNECTED":
      case "DISCONNECTED":
      case "SOCKET_CLOSED":
      case "SOCKET_FAILED":
        return "Connection to the online room was interrupted. Reconnecting automatically...";
      case "ACTION_PENDING":
      case "INPUT_PENDING":
        return "A previous action is still being processed by the room server. Please wait for table sync.";
      case "READY_PENDING":
        return "Readiness confirmation is already in progress. Please wait a moment.";
      case "NOT_CONNECTED":
        return err.message && /return to this window/i.test(err.message)
          ? "Room paused while inactive. Return to this window to resume automatically."
          : "Not connected to the online room. Please wait for table state to sync.";
      case "RECONNECTING":
        return "Reconnecting to the online room. Please wait for table state to sync.";
      case "INVALID_ACTION_ID":
      case "INVALID_INPUT":
        return "Action payload was rejected as invalid. Please try again.";
      case "MATCH_NOT_COMPLETE":
        return "Match results are not ready yet.";
      case "SECURE_RANDOM_UNAVAILABLE":
        return "Browser secure random generator is unavailable.";
      default:
        if (err.message) return err.message;
    }
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

export function formatActionRejectionCode(code?: string): string {
  switch (code) {
    case "ROOM_TABLE_LIMIT_REACHED":
      return "This room has reached the maximum number of active custom tables (15).";
    case "HOST_TABLE_LIMIT_REACHED":
      return "You already have 3 active custom tables open. Close an existing table first.";
    case "INVALID_TABLE_CODE":
      return "Incorrect 4-digit Table Code.";
    case "TABLE_NOT_FOUND":
      return "The requested table was not found or has already closed.";
    case "TABLE_UNAVAILABLE":
      return "This table is currently paused or closed.";
    case "UNAUTHORIZED":
      return "Only the table host can perform this action.";
    case "INSUFFICIENT_FUNDS":
      return "Insufficient Game Coins for this action.";
    case "INSUFFICIENT_LIQUIDITY":
      return "Amount exceeds available table liquidity.";
    case "HOUSE_INSUFFICIENT_LIQUIDITY":
      return "Host bankroll cannot cover this wager. Ask the host to add liquidity or lower your bet.";
    case "INVALID_LIQUIDITY":
      return "Host bankroll must meet the minimum requirement (Min Bet × 10 × Max Seats).";
    case "INVALID_BUY_IN":
      return "Buy-in amount must be at least the table minimum bet and within your wallet balance.";
    case "INVALID_AMOUNT":
      return "Please enter a valid positive amount.";
    case "SEAT_TAKEN":
      return "That seat has already been taken by another player.";
    case "ALREADY_SEATED":
      return "You already occupy a seat at this table (limit: 1 seat per player).";
    case "AGENT_SEAT_LIMIT_REACHED":
      return "Your Agent already occupies a seat at this table (limit: 1 seat per Agent).";
    case "NOT_SEATED":
      return "You are not currently seated at this table.";
    case "TOURNAMENT_LOCKED":
      return "Tournament seats are locked until the tournament concludes.";
    case "NO_READY_PLAYERS":
      return "Not enough ready seats to start the hand yet.";
    case "NOT_YOUR_TURN":
      return "Please wait for your turn to act.";
    case "INVALID_PHASE":
      return "This action is not available during the current table phase.";
    case "CANNOT_DOUBLE":
      return "Double Down is only available on your initial two cards.";
    case "CANNOT_SPLIT":
      return "Split is only available on matching initial two-card pairs (up to 4 hands).";
    case "CANNOT_INSURE":
      return "Insurance is not available on this hand.";
    case "DAILY_CLAIM_ALREADY_USED":
    case "REFILL_NOT_ELIGIBLE":
      return "Today's free 1,000 Coins have already been claimed.";
    case "INVALID_COIN_PACK":
      return "Please select a valid Coins pack ($1, $5, $10, or $50).";
    case "WALLET_SYNC_PENDING":
      return "Syncing your wallet balance from the server. Please wait a moment.";
    case "ACTION_PRECONDITION_FAILED":
      return "Table state changed before your action was applied. Please check the latest table and try again.";
    case "SERVER_TIME_UNAVAILABLE":
      return "Room clock is still synchronizing. Please wait a moment and try again.";
    case "ACTION_UNRESOLVED":
    case "ACTION_OUTCOME_PENDING":
      return "Action outcome is still being confirmed by the server. Please wait for the table state to sync before acting again.";
    default:
      return code
        ? `Action rejected by room server (${code}).`
        : "Action was rejected by the room server.";
  }
}
