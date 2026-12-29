package com.pocketqoder.hardware

import com.pocketqoder.model.ApprovalCard
import com.pocketqoder.model.Question
import com.pocketqoder.model.QuestionOption
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VolumeKeyGateTest {
    private val up = VolumeKeyGate.KEY_VOLUME_UP
    private val down = VolumeKeyGate.KEY_VOLUME_DOWN

    private fun card(id: String, question: Boolean = false) = ApprovalCard(
        sessionId = "s1",
        requestId = id,
        title = "T $id",
        questions = if (question) {
            listOf(Question("h", "Q?", listOf(QuestionOption("A", "d"))))
        } else {
            emptyList()
        },
    )

    private fun ctx(
        card: ApprovalCard? = card("r1"),
        connected: Boolean = true,
        foreground: Boolean = true,
        focused: Boolean = true,
        blocking: Boolean = false,
        submitted: Boolean = false,
    ) = GateContext(connected, foreground, focused, blocking, card, submitted)

    @Test
    fun `volume up approves and volume down denies on clean key up`() {
        val gate = VolumeKeyGate()
        val downRes = gate.onKeyDown(up, 0, 1_000L, ctx())
        assertTrue(downRes.consumed)
        assertNull(downRes.decision)

        val repeatRes = gate.onKeyDown(up, 1, 1_050L, ctx())
        assertTrue(repeatRes.consumed)
        assertNull(repeatRes.decision)

        val upRes = gate.onKeyUp(up, isCanceled = false, eventTimeMs = 1_080L, ctx())
        assertTrue(upRes.consumed)
        assertEquals(KeyDecision("r1", approve = true), upRes.decision)

        assertTrue(gate.onKeyDown(down, 0, 2_000L, ctx()).consumed)
        val deny = gate.onKeyUp(down, false, 2_050L, ctx())
        assertTrue(deny.consumed)
        assertEquals(KeyDecision("r1", approve = false), deny.decision)
    }

    @Test
    fun `first press emits immediately without minimum hold duration`() {
        val gate = VolumeKeyGate()
        gate.onKeyDown(up, 0, 10_000L, ctx())
        val res = gate.onKeyUp(up, false, 10_005L, ctx())
        assertEquals(KeyDecision("r1", true), res.decision)
    }

    @Test
    fun `question cards and ineligible states never intercept volume keys`() {
        val gate = VolumeKeyGate()
        val cases = listOf(
            ctx(card = card("q", question = true)),
            ctx(card = null),
            ctx(connected = false),
            ctx(foreground = false),
            ctx(focused = false),
            ctx(blocking = true),
            ctx(submitted = true),
        )
        for (c in cases) {
            val d = gate.onKeyDown(up, 0, 1_000L, c)
            assertFalse(d.consumed)
            assertNull(d.decision)
            val u = gate.onKeyUp(up, false, 1_050L, c)
            assertFalse(u.consumed)
            assertNull(u.decision)
            gate.clear()
        }
    }

    @Test
    fun `non volume keys are ignored`() {
        val gate = VolumeKeyGate()
        assertFalse(gate.onKeyDown(4, 0, 1_000L, ctx()).consumed)
        assertFalse(gate.onKeyUp(4, false, 1_050L, ctx()).consumed)
    }

    @Test
    fun `canceled key up is consumed without emitting`() {
        val gate = VolumeKeyGate()
        gate.onKeyDown(up, 0, 1_000L, ctx())
        val res = gate.onKeyUp(up, isCanceled = true, eventTimeMs = 1_050L, ctx())
        assertTrue(res.consumed)
        assertNull(res.decision)
    }

    @Test
    fun `paired key up is consumed even if head disappeared or changed`() {
        val gate1 = VolumeKeyGate()
        gate1.onKeyDown(up, 0, 1_000L, ctx(card("r1")))
        val gone = gate1.onKeyUp(up, false, 1_050L, ctx(card = null))
        assertTrue(gone.consumed)
        assertNull(gone.decision)

        val gate2 = VolumeKeyGate()
        gate2.onKeyDown(up, 0, 1_000L, ctx(card("r1")))
        val changed = gate2.onKeyUp(up, false, 1_050L, ctx(card("r2")))
        assertTrue(changed.consumed)
        assertNull(changed.decision)
    }

    @Test
    fun `held key across head change never cascades onto new card until released`() {
        val gate = VolumeKeyGate()
        gate.onKeyDown(up, 0, 1_000L, ctx(card("r1")))

        val repeatOnR2 = gate.onKeyDown(up, 1, 1_100L, ctx(card("r2")))
        assertTrue(repeatOnR2.consumed)
        assertNull(repeatOnR2.decision)

        val upOnR2 = gate.onKeyUp(up, false, 1_200L, ctx(card("r2")))
        assertTrue(upOnR2.consumed)
        assertNull(upOnR2.decision)

        gate.onKeyDown(up, 0, 2_000L, ctx(card("r2")))
        val fresh = gate.onKeyUp(up, false, 2_050L, ctx(card("r2")))
        assertEquals(KeyDecision("r2", true), fresh.decision)
    }

    @Test
    fun `emission rate limit enforces 250ms between emitted decisions`() {
        val gate = VolumeKeyGate()
        gate.onKeyDown(up, 0, 1_000L, ctx(card("r1")))
        assertEquals(KeyDecision("r1", true), gate.onKeyUp(up, false, 1_100L, ctx(card("r1"))).decision)

        gate.onKeyDown(up, 0, 1_150L, ctx(card("r2")))
        val tooSoon = gate.onKeyUp(up, false, 1_349L, ctx(card("r2")))
        assertTrue(tooSoon.consumed)
        assertNull(tooSoon.decision)

        gate.onKeyDown(up, 0, 1_349L, ctx(card("r2")))
        val afterCooldown = gate.onKeyUp(up, false, 1_350L, ctx(card("r2")))
        assertEquals(KeyDecision("r2", true), afterCooldown.decision)
    }

    @Test
    fun `simultaneous held second key cannot cascade on release`() {
        val gate = VolumeKeyGate()
        assertTrue(gate.onKeyDown(up, 0, 1_000L, ctx(card("r1"))).consumed)
        assertFalse(gate.onKeyDown(down, 0, 1_020L, ctx(card("r1"))).consumed)

        val first = gate.onKeyUp(up, false, 1_100L, ctx(card("r1")))
        assertEquals(KeyDecision("r1", true), first.decision)

        val second = gate.onKeyUp(down, false, 2_000L, ctx(card("r1")))
        assertFalse(second.consumed)
        assertNull(second.decision)
    }

    @Test
    fun `clear on focus loss or pause prevents stale repeats and leaves keys to media volume`() {
        val gate = VolumeKeyGate()
        gate.onKeyDown(up, 0, 1_000L, ctx())
        gate.clear()

        val repeatAfterResume = gate.onKeyDown(up, 2, 2_000L, ctx())
        assertFalse(repeatAfterResume.consumed)
        assertNull(repeatAfterResume.decision)

        val upAfterResume = gate.onKeyUp(up, false, 2_050L, ctx())
        assertFalse(upAfterResume.consumed)
        assertNull(upAfterResume.decision)
    }

    @Test
    fun `opening modal while key held blocks decision on release`() {
        val gate = VolumeKeyGate()
        gate.onKeyDown(up, 0, 1_000L, ctx())
        val upModal = gate.onKeyUp(up, false, 1_100L, ctx(blocking = true))
        assertTrue(upModal.consumed)
        assertNull(upModal.decision)
    }
}
