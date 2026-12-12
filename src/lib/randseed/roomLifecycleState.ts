import type { RoomConnectionStatus } from "@randseed/game-sdk";

export interface RoomReplacementEvent {
  previousRoomId: string;
  nextRoomId: string;
  roomEpoch: number;
}

/**
 * Pure state machine tracking authoritative snapshot readiness, reconnect input
 * pausing, and fault-replacement room epochs for RoomClient sessions.
 */
export class RoomLifecycleTracker {
  private activeRoomId: string | null = null;
  private roomEpoch = 0;
  private hasAuthoritativeSnapshot = false;
  private status: RoomConnectionStatus = "idle";

  public getRoomEpoch(): number {
    return this.roomEpoch;
  }

  public getActiveRoomId(): string | null {
    return this.activeRoomId;
  }

  public getStatus(): RoomConnectionStatus {
    return this.status;
  }

  public hasAuthoritativeSnapshotForConnection(): boolean {
    return this.hasAuthoritativeSnapshot;
  }

  public resetOnDisconnect(): { roomEpoch: number } {
    this.roomEpoch += 1;
    this.activeRoomId = null;
    this.hasAuthoritativeSnapshot = false;
    this.status = "idle";
    return { roomEpoch: this.roomEpoch };
  }

  /**
   * Transitions connection status. Any non-connected state (including initial
   * matching/connecting and mid-session reconnecting) immediately revokes
   * snapshot-ready status so player input stays paused until a fresh
   * authoritative snapshot is applied after recovery.
   */
  public handleStatusTransition(nextStatus: RoomConnectionStatus): {
    inputPaused: boolean;
  } {
    this.status = nextStatus;
    if (nextStatus !== "connected") {
      this.hasAuthoritativeSnapshot = false;
      return { inputPaused: true };
    }
    return { inputPaused: !this.hasAuthoritativeSnapshot };
  }

  /**
   * Detects when the platform replaces a faulted room with a new roomId.
   * Bumps `roomEpoch` so any queued/in-flight actions from the old room are
   * deterministically fenced off and never resent to the new room.
   */
  public detectRoomReplacement(
    nextRoomId: string | null | undefined
  ): RoomReplacementEvent | null {
    const normalized =
      typeof nextRoomId === "string" && nextRoomId.trim() ? nextRoomId.trim() : null;
    if (!normalized) return null;

    if (this.activeRoomId && this.activeRoomId !== normalized) {
      const previousRoomId = this.activeRoomId;
      this.roomEpoch += 1;
      this.activeRoomId = normalized;
      this.hasAuthoritativeSnapshot = false;
      return {
        previousRoomId,
        nextRoomId: normalized,
        roomEpoch: this.roomEpoch,
      };
    }

    if (!this.activeRoomId) {
      this.activeRoomId = normalized;
    }
    return null;
  }

  /**
   * Begins processing an incoming authoritative snapshot.
   * Caller must clear old-room state on replacement and apply the snapshot to UI
   * BEFORE calling `markAuthoritativeSnapshotApplied(epoch)`.
   */
  public beginAuthoritativeSnapshot(
    roomId: string | null | undefined
  ): {
    replacement: RoomReplacementEvent | null;
    roomEpoch: number;
  } {
    const replacement = this.detectRoomReplacement(roomId);
    return {
      replacement,
      roomEpoch: this.roomEpoch,
    };
  }

  public markAuthoritativeSnapshotApplied(expectedEpoch: number): void {
    if (this.roomEpoch !== expectedEpoch) return;
    if (this.status === "closed" || this.status === "error") return;
    this.hasAuthoritativeSnapshot = true;
  }

  /**
   * Returns true only when the room is connected AND an authoritative snapshot
   * has been applied for the current connection/room (never before initial
   * snapshot or while reconnecting).
   */
  public canDispatchAction(
    clientStatus: RoomConnectionStatus | undefined,
    hasClientSnapshot: boolean
  ): boolean {
    return (
      clientStatus === "connected" &&
      this.hasAuthoritativeSnapshot &&
      hasClientSnapshot
    );
  }

  /**
   * Verifies that an action originally captured in `capturedEpoch` / `capturedRoomId`
   * still belongs to the active room and was not invalidated by disconnect or
   * platform fault room replacement.
   */
  public isActionEpochCurrent(
    capturedEpoch: number,
    capturedRoomId: string,
    liveRoomId?: string | null
  ): boolean {
    if (this.roomEpoch !== capturedEpoch) return false;
    if (capturedRoomId && liveRoomId && liveRoomId !== capturedRoomId) return false;
    if (capturedRoomId && this.activeRoomId && this.activeRoomId !== capturedRoomId) {
      return false;
    }
    return true;
  }
}
