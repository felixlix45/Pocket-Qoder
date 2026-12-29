package com.pocketqoder.state

import com.pocketqoder.model.AgentState
import com.pocketqoder.model.ApprovalCard
import com.pocketqoder.model.Capabilities
import com.pocketqoder.model.CompanionState
import com.pocketqoder.model.SessionState
import com.pocketqoder.protocol.DownstreamEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CompanionReducerTest {

    private fun card(id: String, sessionId: String = "s1", title: String = "Title $id") =
        ApprovalCard(sessionId = sessionId, requestId = id, title = title)

    private fun session(
        id: String = "s1",
        state: AgentState = AgentState.IDLE,
        caps: Capabilities = Capabilities(),
    ) = SessionState(sessionId = id, state = state, capabilities = caps)

    @Test
    fun `approvals are per-id FIFO and duplicates update in place`() {
        var s = CompanionState(connected = true, lastActivityAt = 1_000L)
        s = CompanionReducer.onApprovalRequired(s, card("a"), 1_100L)
        s = CompanionReducer.onApprovalRequired(s, card("b"), 1_200L)
        s = CompanionReducer.onApprovalRequired(s, card("c"), 1_300L)
        assertEquals(listOf("a", "b", "c"), s.pendingApprovals.map { it.requestId })

        s = CompanionReducer.onApprovalRequired(s, card("b", title = "Updated B"), 1_400L)
        assertEquals(listOf("a", "b", "c"), s.pendingApprovals.map { it.requestId })
        assertEquals("Updated B", s.pendingApprovals[1].title)
        assertEquals(3, s.pendingApprovals.size)
    }

    @Test
    fun `submitted cards remain disabled until bridge dismissal`() {
        var s = CompanionState(connected = true, lastActivityAt = 1_000L)
        s = CompanionReducer.onApprovalRequired(s, card("a"), 1_100L)
        s = CompanionReducer.onApprovalRequired(s, card("b"), 1_200L)
        s = CompanionReducer.onSubmitted(s, "a", 1_300L)
        assertTrue("a" in s.submittedRequestIds)
        assertEquals(listOf("a", "b"), s.pendingApprovals.map { it.requestId })

        s = CompanionReducer.onApprovalRequired(s, card("a", title = "Duplicate push"), 1_400L)
        assertTrue("a" in s.submittedRequestIds)
        assertEquals(listOf("a", "b"), s.pendingApprovals.map { it.requestId })

        assertNull(CompanionReducer.isActionableHead(s, "a"))
        assertNull(CompanionReducer.isActionableHead(s, "b"))

        s = CompanionReducer.onApprovalDismissed(s, "a", 1_500L)
        assertFalse("a" in s.submittedRequestIds)
        assertEquals(listOf("b"), s.pendingApprovals.map { it.requestId })
        assertEquals("b", CompanionReducer.isActionableHead(s, "b")?.requestId)

        s = CompanionReducer.onDisconnected(s, "Disconnected")
        assertTrue(s.pendingApprovals.isEmpty())
        assertTrue(s.submittedRequestIds.isEmpty())
        assertFalse(s.connected)
    }

    @Test
    fun `snapshot reconciles replaces and intersects submitted ids without duplicates`() {
        var s = CompanionState(
            connected = false,
            sessions = listOf(session("old"), session("s1")),
            pendingApprovals = listOf(card("stale"), card("a")),
            submittedRequestIds = setOf("stale", "a"),
            lastActivityAt = 5_000L,
        )
        s = CompanionReducer.onSnapshot(
            s,
            sessions = listOf(session("s1", AgentState.IDLE), session("s1", AgentState.THINKING), session("s2")),
            pendingApprovals = listOf(card("b"), card("a"), card("a", title = "dup-latest")),
            nowMs = 10_000L,
        )
        assertTrue(s.connected)
        assertEquals("Connected", s.connectionStatus)
        assertEquals(listOf("s1", "s2"), s.sessions.map { it.sessionId })
        assertEquals(AgentState.THINKING, s.sessions[0].state)
        assertEquals(listOf("b", "a"), s.pendingApprovals.map { it.requestId })
        assertEquals("dup-latest", s.pendingApprovals[1].title)
        assertEquals(setOf("a"), s.submittedRequestIds)
    }

    @Test
    fun `agent state updates upsert by sessionId preserving order`() {
        var s = CompanionState(
            connected = true,
            sessions = listOf(session("s1"), session("s2")),
            lastActivityAt = 1_000L,
        )
        s = CompanionReducer.onAgentState(s, session("s2", AgentState.TOOL_EXEC), 2_000L)
        assertEquals(listOf("s1", "s2"), s.sessions.map { it.sessionId })
        assertEquals(AgentState.TOOL_EXEC, s.sessions[1].state)

        s = CompanionReducer.onAgentState(s, session("s3"), 2_100L)
        assertEquals(listOf("s1", "s2", "s3"), s.sessions.map { it.sessionId })
    }

    @Test
    fun `isActionableHead enforces connected head match and unsubmitted`() {
        val base = CompanionState(
            connected = false,
            pendingApprovals = listOf(card("a"), card("b")),
            lastActivityAt = 1_000L,
        )
        assertNull(CompanionReducer.isActionableHead(base, "a"))
        val connected = base.copy(connected = true)
        assertEquals("a", CompanionReducer.isActionableHead(connected, "a")?.requestId)
        assertNull(CompanionReducer.isActionableHead(connected, "b"))
        assertNull(CompanionReducer.isActionableHead(connected.copy(submittedRequestIds = setOf("a")), "a"))
    }

    @Test
    fun `interrupt capability requires canInterrupt and SDK mode`() {
        val s = CompanionState(
            connected = true,
            sessions = listOf(
                session("sdk-ok", caps = Capabilities(true, "AGENT_SDK")),
                session("http-cap", caps = Capabilities(true, "HTTP_HOOKS")),
                session("mock-cap", caps = Capabilities(true, "MOCK")),
                session("sdk-nocap", caps = Capabilities(false, "AGENT_SDK")),
            ),
        )
        assertTrue(CompanionReducer.isSessionInterruptCapable(s, "sdk-ok"))
        assertFalse(CompanionReducer.isSessionInterruptCapable(s, "http-cap"))
        assertFalse(CompanionReducer.isSessionInterruptCapable(s, "mock-cap"))
        assertFalse(CompanionReducer.isSessionInterruptCapable(s, "sdk-nocap"))
        assertFalse(CompanionReducer.isSessionInterruptCapable(s, "missing"))
        assertFalse(CompanionReducer.isSessionInterruptCapable(s.copy(connected = false), "sdk-ok"))
    }

    @Test
    fun `session result marks success or error and wakes dimming`() {
        var s = CompanionState(
            connected = true,
            sessions = listOf(session("s1", AgentState.IDLE)),
            dimmed = true,
            lastActivityAt = 1_000L,
        )
        s = CompanionReducer.onSessionResult(
            s,
            DownstreamEvent.SessionResult("s1", AgentState.SUCCESS, "Finished", 4, 900L),
            400_000L,
        )
        assertEquals(AgentState.SUCCESS, s.sessions[0].state)
        assertEquals("Finished", s.sessions[0].taskSummary)
        assertEquals(4, s.sessions[0].filesChanged)
        assertFalse(s.dimmed)
        assertEquals(400_000L, s.lastActivityAt)
    }

    @Test
    fun `dimming after five idle minutes repeated IDLE telemetry does not defeat timer`() {
        val t0 = 1_000_000L
        var s = CompanionState(
            connected = true,
            sessions = listOf(session("s1", AgentState.IDLE)),
            lastActivityAt = t0,
        )

        for (step in 1..9) {
            val now = t0 + step * 30_000L
            s = CompanionReducer.onAgentState(s, session("s1", AgentState.IDLE), now)
            assertFalse("Should not dim at step $step", s.dimmed)
            assertEquals(t0, s.lastActivityAt)
        }

        s = CompanionReducer.onAgentState(s, session("s1", AgentState.IDLE), t0 + 299_999L)
        assertFalse(s.dimmed)
        s = CompanionReducer.onAgentState(s, session("s1", AgentState.IDLE), t0 + 300_000L)
        assertTrue(s.dimmed)
    }

    @Test
    fun `non idle approval question scanner and user interaction control dimming`() {
        val t0 = 500_000L
        var s = CompanionState(
            connected = true,
            sessions = listOf(session("s1", AgentState.IDLE)),
            lastActivityAt = t0,
        )

        s = CompanionReducer.onAgentState(s, session("s1", AgentState.THINKING), t0 + 100_000L)
        assertFalse(s.dimmed)
        assertEquals(t0 + 100_000L, s.lastActivityAt)

        s = CompanionReducer.onAgentState(s, session("s1", AgentState.IDLE), t0 + 120_000L)
        s = CompanionReducer.onAgentState(s, session("s1", AgentState.IDLE), t0 + 120_000L + 300_000L)
        assertTrue(s.dimmed)

        s = CompanionReducer.onApprovalRequired(s, card("a"), t0 + 500_000L)
        assertFalse(s.dimmed)
        assertEquals(t0 + 500_000L, s.lastActivityAt)
        s = CompanionReducer.onApprovalRequired(s, card("a"), t0 + 900_000L)
        assertFalse(s.dimmed)

        s = CompanionReducer.onApprovalDismissed(s, "a", t0 + 950_000L)
        assertFalse(s.dimmed)
        assertEquals(t0 + 950_000L, s.lastActivityAt)

        s = CompanionReducer.onUserInteraction(s, t0 + 1_100_000L)
        assertFalse(s.dimmed)
        assertEquals(t0 + 1_100_000L, s.lastActivityAt)

        s = CompanionReducer.onApprovalRequired(s, card("q"), t0 + 1_200_000L)
        assertFalse(s.dimmed)

        val idleNoScanner = s.copy(pendingApprovals = emptyList())
        val (la, d) = DimmingPolicy.computeDimming(
            prev = idleNoScanner,
            next = idleNoScanner,
            nowMs = t0 + 1_700_000L,
            scannerOpen = true,
        )
        assertFalse(d)
        assertTrue(la >= t0 + 1_200_000L)
    }

    @Test
    fun `battery updates never reset idle timer and heat threshold is above 40C`() {
        val s = CompanionState(connected = true, lastActivityAt = 12_345L)
        val updated = CompanionReducer.onBattery(s, 73, 41.2f)
        assertEquals(73, updated.batteryPercent)
        assertEquals(41.2f, updated.batteryTemperatureC)
        assertEquals(12_345L, updated.lastActivityAt)
        assertFalse(DimmingPolicy.isIdleEligible(false, emptyList(), emptyList(), false))
        assertTrue(DimmingPolicy.isIdleEligible(true, listOf(session(state = AgentState.IDLE)), emptyList(), false))
    }
}
