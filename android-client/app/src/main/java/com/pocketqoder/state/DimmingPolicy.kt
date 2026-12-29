package com.pocketqoder.state

import com.pocketqoder.model.AgentState
import com.pocketqoder.model.ApprovalCard
import com.pocketqoder.model.CompanionState
import com.pocketqoder.model.SessionState

object DimmingPolicy {
    const val IDLE_DIM_TIMEOUT_MS: Long = 300_000L
    const val DIM_BRIGHTNESS: Float = 0.05f

    fun isIdleEligible(
        connected: Boolean,
        sessions: List<SessionState>,
        pendingApprovals: List<ApprovalCard>,
        scannerOpen: Boolean,
    ): Boolean =
        connected &&
            pendingApprovals.isEmpty() &&
            !scannerOpen &&
            sessions.none { it.state != AgentState.IDLE }

    /**
     * Tracks the start of the current continuous idle-eligible period in [CompanionState.lastActivityAt].
     * Repeated IDLE telemetry while already idle-eligible leaves the timer untouched so it cannot defeat dimming.
     */
    fun computeDimming(
        prev: CompanionState,
        next: CompanionState,
        nowMs: Long,
        scannerOpen: Boolean,
        timeoutMs: Long = IDLE_DIM_TIMEOUT_MS,
    ): Pair<Long, Boolean> {
        val nextEligible = isIdleEligible(
            next.connected,
            next.sessions,
            next.pendingApprovals,
            scannerOpen,
        )
        if (!nextEligible) return nowMs to false

        val prevEligible = isIdleEligible(
            prev.connected,
            prev.sessions,
            prev.pendingApprovals,
            scannerOpen,
        )
        if (!prevEligible || prev.lastActivityAt <= 0L) return nowMs to false

        return prev.lastActivityAt to (nowMs - prev.lastActivityAt >= timeoutMs)
    }
}
