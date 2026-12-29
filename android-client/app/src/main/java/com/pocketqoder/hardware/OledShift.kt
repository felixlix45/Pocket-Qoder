package com.pocketqoder.hardware

import kotlin.random.Random

object OledShift {
    const val SHIFT_INTERVAL_MS: Long = 90_000L
    const val MIN_SHIFT_DP: Int = 2
    const val MAX_SHIFT_DP: Int = 6
    const val OUTER_MARGIN_DP: Int = 8

    data class OffsetDp(val x: Int, val y: Int)

    fun nextOffset(random: Random = Random.Default, previous: OffsetDp? = null): OffsetDp {
        var candidate: OffsetDp
        do {
            candidate = OffsetDp(randomMagnitude(random), randomMagnitude(random))
        } while (previous != null && candidate == previous)
        return candidate
    }

    private fun randomMagnitude(random: Random): Int {
        val magnitude = random.nextInt(MIN_SHIFT_DP, MAX_SHIFT_DP + 1)
        return if (random.nextBoolean()) magnitude else -magnitude
    }
}
