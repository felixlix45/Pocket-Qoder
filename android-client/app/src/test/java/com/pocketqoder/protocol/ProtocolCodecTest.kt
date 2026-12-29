package com.pocketqoder.protocol

import com.pocketqoder.model.AgentState
import com.pocketqoder.model.ApprovalCard
import com.pocketqoder.model.Question
import com.pocketqoder.model.QuestionOption
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtocolCodecTest {

    private fun questionCard(requestId: String = "q1", sessionId: String = "s1") = ApprovalCard(
        sessionId = sessionId,
        requestId = requestId,
        title = "Pick",
        questions = listOf(
            Question(
                header = "Mode",
                question = "Which mode?",
                options = listOf(QuestionOption("A", "desc a"), QuestionOption("B", "desc b")),
            ),
            Question(
                header = "Scope",
                question = "Which scope?",
                options = listOf(QuestionOption("X", "")),
                multiSelect = true,
            ),
        ),
    )

    @Test
    fun `parses authoritative session snapshot with mixed pending items`() {
        val text = """
            {
              "type": "session_snapshot",
              "sessionId": "*",
              "timestamp": 1730000000000,
              "sessions": [{
                "sessionId": "s1",
                "repoName": "repo",
                "state": "TOOL_EXEC",
                "taskSummary": "building",
                "activeTool": {"name": "Bash"},
                "activeSubagents": 2,
                "filesChanged": 3,
                "capabilities": {"canInterrupt": true, "mode": "AGENT_SDK"}
              }],
              "pendingApprovals": [
                {
                  "type": "approval_required",
                  "sessionId": "s1",
                  "requestId": "r1",
                  "timestamp": 1730000000001,
                  "actionType": "Bash",
                  "title": "Run ls",
                  "preview": "ls -la",
                  "riskLevel": "LOW",
                  "supportsSessionAllow": true,
                  "sessionAllowPreview": "ls *"
                },
                {
                  "type": "question_required",
                  "sessionId": "s1",
                  "requestId": "q1",
                  "timestamp": 1730000000002,
                  "title": "Clarify",
                  "questions": [
                    {
                      "header": "Mode",
                      "question": "Which mode?",
                      "options": [{"label": "A", "description": "desc a", "preview": "pa"}],
                      "multiSelect": false
                    }
                  ]
                }
              ]
            }
        """.trimIndent()

        val event = ProtocolCodec.parseDownstream(text)
        assertTrue(event is DownstreamEvent.Snapshot)
        val snap = event as DownstreamEvent.Snapshot
        assertEquals(1, snap.sessions.size)
        val s = snap.sessions.single()
        assertEquals(AgentState.TOOL_EXEC, s.state)
        assertEquals("", s.activeTool?.detail)
        assertEquals(0, s.activeTasks)
        assertTrue(s.capabilities.canInterrupt)
        assertEquals("AGENT_SDK", s.capabilities.mode)

        assertEquals(2, snap.pendingApprovals.size)
        val approval = snap.pendingApprovals[0]
        assertEquals("r1", approval.requestId)
        assertTrue(approval.supportsSessionAllow)
        assertEquals("ls *", approval.sessionAllowPreview)
        assertTrue(approval.questions.isEmpty())

        val question = snap.pendingApprovals[1]
        assertEquals("q1", question.requestId)
        assertEquals(1, question.questions.size)
        assertEquals("pa", question.questions[0].options[0].preview)
        assertEquals("Which mode?", question.questions[0].question)
        assertFalse(question.questions[0].multiSelect)
    }

    @Test
    fun `parses downstream events and heartbeat`() {
        val agent = ProtocolCodec.parseDownstream(
            """{"type":"agent_state","sessionId":"s1","timestamp":1,"state":"IDLE","repoName":"r","taskSummary":"","activeSubagents":0,"filesChanged":0,"capabilities":{"canInterrupt":false,"mode":"HTTP_HOOKS"}}""",
        )
        assertEquals(AgentState.IDLE, (agent as DownstreamEvent.AgentStateUpdate).session.state)

        val dismissed = ProtocolCodec.parseDownstream(
            """{"type":"approval_dismissed","sessionId":"s1","requestId":"r1","reason":"timeout","timestamp":5}""",
        ) as DownstreamEvent.ApprovalDismissed
        assertEquals("r1", dismissed.requestId)

        val result = ProtocolCodec.parseDownstream(
            """{"type":"session_result","sessionId":"s1","timestamp":6,"status":"SUCCESS","summary":"done","filesChanged":2,"durationMs":1200}""",
        ) as DownstreamEvent.SessionResult
        assertEquals(AgentState.SUCCESS, result.status)
        assertEquals(2, result.filesChanged)

        assertEquals(
            DownstreamEvent.ServerHeartbeat,
            ProtocolCodec.parseDownstream("""{"type":"heartbeat","sessionId":"*","timestamp":7}"""),
        )
    }

    @Test
    fun `rejects malformed packets and bad types without throwing`() {
        val bad = listOf(
            "",
            "not json",
            "{broken",
            """{"type":"session_snapshot","sessionId":"s1","timestamp":1,"sessions":[],"pendingApprovals":[]}""",
            """{"type":"session_snapshot","sessionId":"*","timestamp":1,"sessions":[]}""",
            """{"type":"agent_state","sessionId":"s1","state":"IDLE"}""",
            """{"type":"agent_state","sessionId":"","state":"IDLE","timestamp":1}""",
            """{"type":"agent_state","sessionId":"s1","state":"NOT_A_STATE","timestamp":1}""",
            """{"type":"agent_state","sessionId":"s1","state":"IDLE","timestamp":-5}""",
            """{"type":"agent_state","sessionId":"s1","state":"IDLE","timestamp":"soon"}""",
            """{"type":"agent_state","sessionId":"s1","state":"IDLE","timestamp":1,"capabilities":{"canInterrupt":"yes"}}""",
            """{"type":"agent_state","sessionId":"s1","state":"IDLE","timestamp":1,"capabilities":{"canInterrupt":true,"mode":"EVIL"}}""",
            """{"type":"approval_required","sessionId":"s1","requestId":"r1","timestamp":1,"title":"T","supportsSessionAllow":"yes"}""",
            """{"type":"approval_required","sessionId":"s1","requestId":"r1","timestamp":1,"title":"T","riskLevel":"EXTREME"}""",
            """{"type":"question_required","sessionId":"s1","requestId":"q1","timestamp":1,"title":"Q","questions":"oops"}""",
            """{"type":"question_required","sessionId":"s1","requestId":"q1","timestamp":1,"title":"Q","questions":[{"header":"h","question":"","options":[]}]}""",
            """{"type":"question_required","sessionId":"s1","requestId":"q1","timestamp":1,"title":"Q","questions":[{"header":"h","question":"ok?","options":[{"label":"a","description":"d","preview":123}]}]}""",
            """{"type":"session_snapshot","sessionId":"*","timestamp":1,"sessions":[],"pendingApprovals":[{"type":"weird","sessionId":"s1","requestId":"x","timestamp":1}]}""",
            """{"type":"session_result","sessionId":"s1","timestamp":1,"status":"RUNNING","summary":"x","filesChanged":0,"durationMs":1}""",
            """{"type":"unknown_future_packet","sessionId":"s1","timestamp":1}""",
            """{"type":"heartbeat","sessionId":"*","timestamp":1} trailing""",
        )
        for (payload in bad) {
            assertNull("Expected null for: $payload", ProtocolCodec.parseDownstream(payload))
        }
    }

    @Test
    fun `upstream approval decision has exact strict keys and interrupt only on deny`() {
        val approve = JSONObject(
            ProtocolCodec.buildApprovalDecision("s1", "r1", true, true, true, 123L),
        )
        assertEquals(
            setOf("type", "sessionId", "timestamp", "requestId", "decision", "allowForSession"),
            approve.keys().asSequence().toSet(),
        )
        assertEquals("approval_decision", approve.getString("type"))
        assertEquals("s1", approve.getString("sessionId"))
        assertEquals("APPROVE", approve.getString("decision"))
        assertTrue(approve.getBoolean("allowForSession"))

        val denyPlain = JSONObject(
            ProtocolCodec.buildApprovalDecision("s1", "r1", false, true, false, 124L),
        )
        assertFalse(denyPlain.has("interrupt"))
        assertEquals("DENY", denyPlain.getString("decision"))
        assertFalse(denyPlain.getBoolean("allowForSession"))

        val denyInterrupt = JSONObject(
            ProtocolCodec.buildApprovalDecision("s1", "r1", false, false, true, 125L),
        )
        assertEquals(
            setOf("type", "sessionId", "timestamp", "requestId", "decision", "allowForSession", "interrupt"),
            denyInterrupt.keys().asSequence().toSet(),
        )
        assertTrue(denyInterrupt.getBoolean("interrupt"))
    }

    @Test
    fun `question answer interrupt and heartbeat builders match strict schemas`() {
        val answers = linkedMapOf("Which mode?" to "A", "Which scope?" to "X, Y")
        val qa = JSONObject(ProtocolCodec.buildQuestionAnswer("s2", "q9", answers, 999L))
        assertEquals(
            setOf("type", "sessionId", "timestamp", "requestId", "answers"),
            qa.keys().asSequence().toSet(),
        )
        val ansObj = qa.getJSONObject("answers")
        assertEquals(setOf("Which mode?", "Which scope?"), ansObj.keys().asSequence().toSet())
        assertEquals("A", ansObj.getString("Which mode?"))

        val intr = JSONObject(ProtocolCodec.buildInterruptSession("s2", 1000L))
        assertEquals(setOf("type", "sessionId", "timestamp"), intr.keys().asSequence().toSet())
        assertEquals("interrupt_session", intr.getString("type"))

        val hb = JSONObject(ProtocolCodec.buildHeartbeat(1001L))
        assertEquals(setOf("type", "sessionId", "timestamp"), hb.keys().asSequence().toSet())
        assertEquals("*", hb.getString("sessionId"))
    }

    @Test
    fun `validate answers enforces exact keys nonblank values and schema limits`() {
        val card = questionCard()
        assertTrue(ProtocolCodec.validateAnswers(card, mapOf("Which mode?" to "A", "Which scope?" to "X")))
        assertFalse(ProtocolCodec.validateAnswers(card, mapOf("Which mode?" to "A")))
        assertFalse(
            ProtocolCodec.validateAnswers(
                card,
                mapOf("Which mode?" to "A", "Which scope?" to "X", "extra" to "y"),
            ),
        )
        assertFalse(ProtocolCodec.validateAnswers(card, mapOf("wrong" to "A", "keys" to "X")))
        assertFalse(ProtocolCodec.validateAnswers(card, mapOf("Which mode?" to "   ", "Which scope?" to "X")))
        assertFalse(ProtocolCodec.validateAnswers(card, mapOf("Which mode?" to "", "Which scope?" to "X")))
        assertFalse(ProtocolCodec.validateAnswers(card, mapOf("Which mode?" to "A".repeat(8001), "Which scope?" to "X")))

        val toolCard = ApprovalCard(sessionId = "s1", requestId = "r1", title = "T")
        assertFalse(ProtocolCodec.validateAnswers(toolCard, emptyMap()))
        assertNotNull(card.questions)
    }
}
