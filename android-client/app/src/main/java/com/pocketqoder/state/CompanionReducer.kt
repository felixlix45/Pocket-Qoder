package com.pocketqoder.state

import com.pocketqoder.model.ApprovalCard
import com.pocketqoder.model.CompanionState
import com.pocketqoder.model.SessionState
import com.pocketqoder.protocol.DownstreamEvent

object CompanionReducer {

    fun onConnecting(state: CompanionState, status: String = "Connecting"): CompanionState =
        state.copy(
            connected = false,
            pendingApprovals = emptyList(),
            submittedRequestIds = emptySet(),
            dimmed = false,
            connectionStatus = status,
        )

    fun onSyncing(state: CompanionState, nowMs: Long): CompanionState =
        state.copy(
            connected = false,
            pendingApprovals = emptyList(),
            submittedRequestIds = emptySet(),
            dimmed = false,
            lastActivityAt = nowMs,
            connectionStatus = "Syncing",
        )

    fun onDisconnected(state: CompanionState, status: String, error: String? = null): CompanionState =
        state.copy(
            connected = false,
            pendingApprovals = emptyList(),
            submittedRequestIds = emptySet(),
            dimmed = false,
            connectionStatus = status,
            error = error,
        )

    fun onSnapshot(
        state: CompanionState,
        sessions: List<SessionState>,
        pendingApprovals: List<ApprovalCard>,
        nowMs: Long,
        scannerOpen: Boolean = false,
    ): CompanionState {
        val dedupedSessions = dedupeSessions(sessions)
        val dedupedPending = dedupePending(pendingApprovals)
        val liveIds = dedupedPending.mapTo(HashSet()) { it.requestId }

        val next = state.copy(
            connected = true,
            connectionStatus = "Connected",
            error = null,
            sessions = dedupedSessions,
            pendingApprovals = dedupedPending,
            submittedRequestIds = state.submittedRequestIds.intersect(liveIds),
        )
        return applyDimming(state, next, nowMs, scannerOpen)
    }

    fun onAgentState(
        state: CompanionState,
        session: SessionState,
        nowMs: Long,
        scannerOpen: Boolean = false,
    ): CompanionState {
        val updated = state.sessions.toMutableList()
        val index = updated.indexOfFirst { it.sessionId == session.sessionId }
        if (index >= 0) updated[index] = session else updated.add(session)
        val next = state.copy(sessions = updated)
        return applyDimming(state, next, nowMs, scannerOpen)
    }

    fun onApprovalRequired(
        state: CompanionState,
        card: ApprovalCard,
        nowMs: Long,
        scannerOpen: Boolean = false,
    ): CompanionState {
        val updated = state.pendingApprovals.toMutableList()
        val index = updated.indexOfFirst { it.requestId == card.requestId }
        if (index >= 0) updated[index] = card else updated.add(card)
        val next = state.copy(pendingApprovals = updated)
        return applyDimming(state, next, nowMs, scannerOpen)
    }

    fun onApprovalDismissed(
        state: CompanionState,
        requestId: String,
        nowMs: Long,
        scannerOpen: Boolean = false,
    ): CompanionState {
        val next = state.copy(
            pendingApprovals = state.pendingApprovals.filterNot { it.requestId == requestId },
            submittedRequestIds = state.submittedRequestIds - requestId,
        )
        return applyDimming(state, next, nowMs, scannerOpen)
    }

    fun onSessionResult(
        state: CompanionState,
        result: DownstreamEvent.SessionResult,
        nowMs: Long,
        scannerOpen: Boolean = false,
    ): CompanionState {
        val updated = state.sessions.map { session ->
            if (session.sessionId == result.sessionId) {
                session.copy(
                    state = result.status,
                    taskSummary = result.summary.ifEmpty { session.taskSummary },
                    filesChanged = result.filesChanged,
                    activeTool = null,
                )
            } else {
                session
            }
        }
        val next = state.copy(sessions = updated)
        return applyDimming(state, next, nowMs, scannerOpen)
    }

    fun onSubmitted(
        state: CompanionState,
        requestId: String,
        nowMs: Long,
        scannerOpen: Boolean = false,
    ): CompanionState {
        val next = state.copy(submittedRequestIds = state.submittedRequestIds + requestId)
        return applyDimming(state, next, nowMs, scannerOpen).copy(dimmed = false)
    }

    fun onUserInteraction(state: CompanionState, nowMs: Long): CompanionState =
        state.copy(lastActivityAt = nowMs, dimmed = false)

    fun onBattery(state: CompanionState, percent: Int, temperatureC: Float): CompanionState =
        state.copy(
            batteryPercent = if (percent in -1..100) percent else -1,
            batteryTemperatureC = temperatureC,
        )

    fun onError(state: CompanionState, message: String?): CompanionState =
        state.copy(error = message)

    fun isActionableHead(state: CompanionState, requestId: String): ApprovalCard? {
        if (!state.connected) return null
        val head = state.pendingApprovals.firstOrNull() ?: return null
        if (head.requestId != requestId) return null
        if (requestId in state.submittedRequestIds) return null
        return head
    }

    fun isSessionInterruptCapable(state: CompanionState, sessionId: String): Boolean {
        if (!state.connected || sessionId.isBlank()) return false
        val session = state.sessions.firstOrNull { it.sessionId == sessionId } ?: return false
        return session.capabilities.canInterrupt &&
            (session.capabilities.mode.equals("AGENT_SDK", ignoreCase = true) ||
                session.capabilities.mode.equals("SDK", ignoreCase = true))
    }

    private fun applyDimming(
        prev: CompanionState,
        next: CompanionState,
        nowMs: Long,
        scannerOpen: Boolean,
    ): CompanionState {
        val (lastActivityAt, dimmed) = DimmingPolicy.computeDimming(prev, next, nowMs, scannerOpen)
        return next.copy(lastActivityAt = lastActivityAt, dimmed = dimmed)
    }

    private fun dedupeSessions(sessions: List<SessionState>): List<SessionState> {
        val byId = LinkedHashMap<String, SessionState>()
        for (session in sessions) byId[session.sessionId] = session
        return byId.values.toList()
    }

    private fun dedupePending(cards: List<ApprovalCard>): List<ApprovalCard> {
        val byId = LinkedHashMap<String, ApprovalCard>()
        for (card in cards) byId[card.requestId] = card
        return byId.values.toList()
    }
}
