package com.pocketqoder.protocol

import com.pocketqoder.model.AgentState
import com.pocketqoder.model.ApprovalCard
import com.pocketqoder.model.SessionState

sealed interface DownstreamEvent {
    data class Snapshot(
        val sessions: List<SessionState>,
        val pendingApprovals: List<ApprovalCard>,
    ) : DownstreamEvent

    data class AgentStateUpdate(val session: SessionState) : DownstreamEvent

    data class ApprovalUpsert(val card: ApprovalCard) : DownstreamEvent

    data class ApprovalDismissed(
        val sessionId: String,
        val requestId: String,
        val reason: String,
    ) : DownstreamEvent

    data class SessionResult(
        val sessionId: String,
        val status: AgentState,
        val summary: String,
        val filesChanged: Int,
        val durationMs: Long,
    ) : DownstreamEvent

    data object ServerHeartbeat : DownstreamEvent
}
