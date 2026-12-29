package com.pocketqoder.hardware

import com.pocketqoder.model.ApprovalCard

data class GateContext(
    val connected: Boolean,
    val foreground: Boolean,
    val windowFocused: Boolean,
    val uiBlocking: Boolean,
    val head: ApprovalCard?,
    val headSubmitted: Boolean,
) {
    val eligible: Boolean
        get() = connected &&
            foreground &&
            windowFocused &&
            !uiBlocking &&
            head != null &&
            head.questions.isEmpty() &&
            !headSubmitted
}

data class KeyDecision(val requestId: String, val approve: Boolean)

data class KeyResult(val consumed: Boolean, val decision: KeyDecision? = null)

class VolumeKeyGate {
    private val downKeys = HashSet<Int>()
    private val consumedKeys = HashSet<Int>()
    private val latchedRequestIds = HashMap<Int, String>()
    private val blockedUntilRelease = HashSet<Int>()
    private var lastHeadRequestId: String? = null
    private var lastEmitTimeMs: Long? = null

    fun onKeyDown(keyCode: Int, repeatCount: Int, eventTimeMs: Long, ctx: GateContext): KeyResult {
        if (!isVolumeKey(keyCode)) return KeyResult(false)
        syncContext(ctx)

        if (repeatCount != 0) {
            return KeyResult(consumed = keyCode in consumedKeys)
        }

        downKeys.add(keyCode)
        if (!ctx.eligible || keyCode in blockedUntilRelease || downKeys.size > 1) {
            blockedUntilRelease.add(keyCode)
            latchedRequestIds.remove(keyCode)
            return KeyResult(consumed = false)
        }

        val headRequestId = ctx.head?.requestId
        if (headRequestId == null) {
            blockedUntilRelease.add(keyCode)
            return KeyResult(consumed = false)
        }

        consumedKeys.add(keyCode)
        latchedRequestIds[keyCode] = headRequestId
        return KeyResult(consumed = true)
    }

    fun onKeyUp(keyCode: Int, isCanceled: Boolean, eventTimeMs: Long, ctx: GateContext): KeyResult {
        if (!isVolumeKey(keyCode)) return KeyResult(false)
        syncContext(ctx)

        downKeys.remove(keyCode)
        val wasConsumed = consumedKeys.remove(keyCode)
        val wasBlocked = blockedUntilRelease.remove(keyCode)
        val latchedId = latchedRequestIds.remove(keyCode)

        if (!wasConsumed) {
            return KeyResult(consumed = false)
        }

        val lastEmit = lastEmitTimeMs
        val cooldownElapsed = lastEmit == null || (eventTimeMs - lastEmit) >= MIN_INTERVAL_MS
        val canEmit = !isCanceled &&
            !wasBlocked &&
            latchedId != null &&
            ctx.eligible &&
            ctx.head?.requestId == latchedId &&
            cooldownElapsed

        if (!canEmit || latchedId == null) {
            return KeyResult(consumed = true)
        }

        lastEmitTimeMs = eventTimeMs
        blockedUntilRelease.addAll(downKeys)
        for (other in downKeys) {
            latchedRequestIds.remove(other)
        }
        return KeyResult(
            consumed = true,
            decision = KeyDecision(requestId = latchedId, approve = keyCode == KEY_VOLUME_UP),
        )
    }

    fun clear() {
        downKeys.clear()
        consumedKeys.clear()
        latchedRequestIds.clear()
        blockedUntilRelease.clear()
        lastHeadRequestId = null
        lastEmitTimeMs = null
    }

    private fun syncContext(ctx: GateContext) {
        val headId = ctx.head?.requestId
        if (headId != lastHeadRequestId) {
            blockedUntilRelease.addAll(downKeys)
            for (key in downKeys) latchedRequestIds.remove(key)
            lastHeadRequestId = headId
        }
        if (!ctx.eligible) {
            blockedUntilRelease.addAll(downKeys)
            for (key in downKeys) latchedRequestIds.remove(key)
        }
    }

    companion object {
        const val KEY_VOLUME_UP: Int = 24
        const val KEY_VOLUME_DOWN: Int = 25
        const val MIN_INTERVAL_MS: Long = 250L

        fun isVolumeKey(keyCode: Int): Boolean =
            keyCode == KEY_VOLUME_UP || keyCode == KEY_VOLUME_DOWN
    }
}
