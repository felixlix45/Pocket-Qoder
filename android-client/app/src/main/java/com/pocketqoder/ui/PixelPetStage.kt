package com.pocketqoder.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import com.pocketqoder.model.AgentState
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlin.math.floor
import kotlin.math.roundToInt

private val QuestionGlyph = listOf(
    ".###.",
    "#...#",
    "....#",
    "...#.",
    "..#..",
    ".....",
    "..#.."
)

private val BangGlyph = listOf(
    ".#.",
    ".#.",
    ".#.",
    ".#.",
    ".#.",
    "...",
    ".#."
)

private val ZeeGlyph = listOf(
    "#####",
    "...#.",
    "..#..",
    ".#...",
    "#####"
)

private val CrownGlyph = listOf(
    "#..#..#",
    "##.#.##",
    "#######",
    "#######"
)

private val SubagentTints = listOf(
    Color(0xFF3DF5C8),
    Color(0xFF45C8FF),
    Color(0xFFC98DFF),
    Color(0xFFFFD166)
)

@Composable
internal fun PixelPetStage(
    state: AgentState,
    activeSubagents: Int,
    dimmed: Boolean,
    modifier: Modifier = Modifier
) {
    val tick by produceState(initialValue = 0L, key1 = dimmed) {
        while (isActive) {
            delay(if (dimmed) 2000L else 420L)
            value = (value + 1L) % 100000L
        }
    }

    val accent = accentForState(state)
    val ambientAlpha = if (dimmed) 0.7f else 1f
    val safeClones = activeSubagents.coerceAtLeast(0)

    Canvas(
        modifier = modifier
            .fillMaxSize()
            .semantics {
                contentDescription = "Agent pixel pet ${state.name}, $safeClones active subagents"
            }
    ) {
        val w = size.width
        val h = size.height
        if (w < 8f || h < 8f) return@Canvas

        val horizBudget = when {
            safeClones <= 0 -> 40f
            safeClones <= 2 -> 50f
            else -> 60f
        }
        val px = floor(minOf(w / horizBudget, h * 0.88f / 26f)).coerceAtLeast(1f)
        val originX = floor((w - 20f * px) / 2f)
        val originY = floor(h * 0.06f + 7f * px)
        val frame = tick.toInt()
        val centerX = originX + 10f * px

        fun rect(x: Int, y: Int, rw: Int, rh: Int, color: Color, alpha: Float = 1f) {
            if (rw <= 0 || rh <= 0) return
            drawRect(
                color = color,
                topLeft = Offset(originX + x * px, originY + y * px),
                size = Size(rw * px, rh * px),
                alpha = alpha * ambientAlpha
            )
        }

        fun glyph(rows: List<String>, startCol: Int, startRow: Int, color: Color, alpha: Float = 1f) {
            rows.forEachIndexed { r, line ->
                line.forEachIndexed { c, ch ->
                    if (ch != '.') rect(startCol + c, startRow + r, 1, 1, color, alpha)
                }
            }
        }

        // Faint ambient star dust (pure black background preserved for OLED).
        val dustColor = accent.copy(alpha = 0.28f)
        val dustSpots = listOf(
            Pair(-7, 2), Pair(26, 1), Pair(-9, 13), Pair(28, 12), Pair(-5, -4), Pair(25, -5)
        )
        dustSpots.forEachIndexed { idx, (dx, dy) ->
            if ((frame + idx) % 3 != 0) rect(dx, dy, 1, 1, dustColor, 0.6f)
        }

        // Ground shadow pad.
        val padOutline = darkShade(accent, 0.22f)
        rect(4, 19, 12, 1, padOutline)
        rect(6, 20, 8, 1, padOutline)

        // Mini-clone fan-out (drawn behind/beside main pet).
        val drawnClones = safeClones.coerceAtMost(8)
        if (drawnClones > 0) {
            val availHalfUnits = ((w / 2f - 6f) / px).coerceAtLeast(11f)
            val outerCenterUnits = (availHalfUnits - 3f).coerceAtLeast(11f)
            val innerCenterUnits = minOf(14.5f, outerCenterUnits)
            val maxPairIndex = (drawnClones - 1) / 2
            val stepUnits = if (maxPairIndex > 0) {
                ((outerCenterUnits - innerCenterUnits) / maxPairIndex).coerceAtLeast(0f)
            } else 0f
            val cpx = floor(px * minOf(0.62f, (stepUnits / 11f).coerceIn(0.42f, 0.62f))).coerceAtLeast(1f)
            val hoverSteps = floatArrayOf(0f, -0.7f, -1f, -0.7f)

            for (i in 0 until drawnClones) {
                val side = if (i % 2 == 0) -1 else 1
                val pairIndex = i / 2
                val unitOffset = if (maxPairIndex == 0) {
                    innerCenterUnits
                } else {
                    innerCenterUnits + pairIndex * stepUnits
                }
                val cloneCenterX = floor(centerX + side * unitOffset * px)
                val hoverPx = (hoverSteps[(frame + i) % 4] * cpx).roundToInt()
                val cloneCenterY = floor(originY + (10f - pairIndex * 2.3f) * px) + hoverPx
                val cloneOx = floor(cloneCenterX - 5f * cpx)
                val cloneOy = floor(cloneCenterY - 5f * cpx)
                val tint = SubagentTints[i % SubagentTints.size]

                // Dotted pixel tether to main pet shoulder.
                val targetX = if (side < 0) originX + 2f * px else originX + 18f * px
                val targetY = originY + 10f * px
                for (d in 1..3) {
                    val frac = d / 4f
                    val dotX = floor(cloneCenterX + (targetX - cloneCenterX) * frac)
                    val dotY = floor((cloneOy + 9f * cpx) + (targetY - (cloneOy + 9f * cpx)) * frac)
                    drawRect(
                        color = tint,
                        topLeft = Offset(dotX, dotY),
                        size = Size(cpx, cpx),
                        alpha = 0.55f * ambientAlpha
                    )
                }

                fun cRect(cx: Int, cy: Int, cw: Int, ch: Int, col: Color) {
                    drawRect(
                        color = col,
                        topLeft = Offset(cloneOx + cx * cpx, cloneOy + cy * cpx),
                        size = Size(cw * cpx, ch * cpx),
                        alpha = ambientAlpha
                    )
                }

                val shellDark = darkShade(tint, 0.42f)
                val shellLight = Color(
                    red = (tint.red + (1f - tint.red) * 0.35f),
                    green = (tint.green + (1f - tint.green) * 0.35f),
                    blue = (tint.blue + (1f - tint.blue) * 0.35f)
                )
                // Antenna
                cRect(4, 0, 2, 1, tint)
                // Shell outline + fill (pixel-rounded)
                cRect(2, 1, 6, 8, shellDark)
                cRect(1, 2, 8, 6, shellDark)
                cRect(2, 2, 6, 6, tint)
                cRect(1, 3, 8, 4, tint)
                cRect(2, 2, 6, 1, shellLight)
                // Visor
                cRect(2, 3, 6, 4, HudColors.VisorBg)
                // Eyes (phase-shifted blink)
                if ((frame + i * 2) % 11 == 5) {
                    cRect(3, 5, 1, 1, HudColors.WhiteGlow)
                    cRect(6, 5, 1, 1, HudColors.WhiteGlow)
                } else {
                    cRect(3, 4, 1, 2, HudColors.WhiteGlow)
                    cRect(6, 4, 1, 2, HudColors.WhiteGlow)
                }
                // Feet
                cRect(2, 9, 2, 1, shellDark)
                cRect(6, 9, 2, 1, shellDark)
            }
        }

        // Main pet antenna.
        val antennaBlink = (frame % 4 != 3)
        rect(9, 1, 2, 3, darkShade(accent, 0.45f))
        rect(8, 0, 4, 2, if (antennaBlink) accent else darkShade(accent, 0.6f))
        if (antennaBlink) rect(9, 0, 2, 1, HudColors.WhiteGlow)

        // Feet (animated step on active states).
        val activeFootwork = state == AgentState.TOOL_EXEC || state == AgentState.THINKING
        val leftLift = if (activeFootwork && frame % 2 == 0) -1 else 0
        val rightLift = if (activeFootwork && frame % 2 == 1) -1 else 0
        val footDark = darkShade(accent, 0.4f)
        rect(4, 16 + leftLift, 4, 3 - leftLift, footDark)
        rect(5, 16 + leftLift, 2, 1, accent)
        rect(12, 16 + rightLift, 4, 3 - rightLift, footDark)
        rect(13, 16 + rightLift, 2, 1, accent)

        // Arms (raised on success / approval / error).
        val armsUp = state == AgentState.SUCCESS || state == AgentState.APPROVAL_NEEDED
        val armY = if (armsUp) 8 + (if (frame % 2 == 0) -1 else 0) else 11
        rect(0, armY, 2, 4, footDark)
        rect(18, armY, 2, 4, footDark)
        rect(0, armY, 2, 1, accent)
        rect(18, armY, 2, 1, accent)

        // Pixel-rounded shell body.
        val outline = darkShade(accent, 0.36f)
        val shadow = darkShade(accent, 0.72f)
        val highlight = Color(
            red = accent.red + (1f - accent.red) * 0.4f,
            green = accent.green + (1f - accent.green) * 0.4f,
            blue = accent.blue + (1f - accent.blue) * 0.4f
        )
        rect(2, 4, 16, 12, outline)
        rect(1, 5, 18, 10, outline)
        rect(2, 5, 16, 10, accent)
        rect(1, 6, 18, 8, accent)
        rect(4, 5, 12, 1, highlight)
        rect(2, 6, 1, 2, highlight)
        rect(2, 13, 16, 2, shadow)
        rect(17, 7, 1, 5, shadow)
        rect(9, 14, 2, 1, if (state == AgentState.ERROR && frame % 2 == 0) HudColors.Error else outline)

        // Visor face screen.
        rect(3, 6, 14, 8, outline)
        rect(4, 7, 12, 6, HudColors.VisorBg)
        rect(5, 7, 10, 1, Color(0xFF0B1826))

        val eyeBright = if (state == AgentState.ERROR) HudColors.Error else HudColors.WhiteGlow
        val eyeAccent = if (state == AgentState.ERROR) HudColors.Error else accent

        when (state) {
            AgentState.IDLE -> {
                if (frame % 9 == 4) {
                    rect(6, 9, 2, 1, eyeBright)
                    rect(12, 9, 2, 1, eyeBright)
                } else {
                    rect(6, 8, 2, 3, eyeBright)
                    rect(12, 8, 2, 3, eyeBright)
                    rect(7, 8, 1, 1, eyeAccent)
                    rect(13, 8, 1, 1, eyeAccent)
                }
                rect(8, 10, 1, 1, eyeAccent)
                rect(11, 10, 1, 1, eyeAccent)
                rect(9, 11, 2, 1, eyeAccent)
                // Floating Z glyph drifting on a discrete 4-step loop
                val step = frame % 4
                val zx = 20 + (step / 2)
                val zy = 3 - step
                glyph(ZeeGlyph, zx, zy, accent, 0.85f - step * 0.15f)
            }

            AgentState.THINKING -> {
                rect(7, 8, 2, 2, eyeBright)
                rect(13, 8, 2, 2, eyeBright)
                rect(8, 8, 1, 1, eyeAccent)
                rect(14, 8, 1, 1, eyeAccent)
                val mouthShift = if (frame % 2 == 0) 0 else 1
                rect(9 + mouthShift, 11, 2, 1, eyeAccent)
                // Rising thought bubbles above right shoulder
                val s = frame % 4
                rect(21, 6 - s, 1, 1, accent, 0.7f)
                rect(22, 3 - s, 2, 2, accent, 0.85f)
                rect(24, -1 - s / 2, 3, 3, accent, 0.95f)
                rect(25, -0 - s / 2, 1, 1, HudColors.VisorBg)
            }

            AgentState.TOOL_EXEC -> {
                // Safety helmet band + lamp
                rect(1, 3, 18, 2, HudColors.Approval)
                rect(2, 3, 16, 1, Color(0xFFFFD97D))
                rect(9, 2, 2, 1, HudColors.WhiteGlow)
                // Determined brows + eyes
                rect(5, 7, 3, 1, eyeAccent)
                rect(8, 8, 1, 1, eyeAccent)
                rect(12, 8, 1, 1, eyeAccent)
                rect(12, 7, 3, 1, eyeAccent)
                rect(6, 8, 2, 2, eyeBright)
                rect(12, 8, 2, 2, eyeBright)
                // Grit mouth
                rect(8, 11, 4, 1, eyeAccent)
                rect(9, 11, 1, 1, HudColors.VisorBg)
                // Wrench + sparks on right hand
                val wShift = frame % 3 - 1
                val wy = 5 + wShift
                rect(19, wy + 2, 2, 6, Color(0xFFB8C6D6))
                rect(18, wy, 4, 2, Color(0xFFB8C6D6))
                rect(19, wy, 2, 1, HudColors.OledBlack)
                if (frame % 2 == 0) {
                    rect(23, wy - 1, 1, 1, HudColors.Approval)
                    rect(24, wy + 1, 1, 1, HudColors.Approval)
                    rect(22, wy - 2, 1, 1, HudColors.WhiteGlow)
                } else {
                    rect(22, wy - 1, 2, 1, HudColors.Approval)
                    rect(23, wy + 3, 1, 1, HudColors.WhiteGlow)
                }
            }

            AgentState.APPROVAL_NEEDED -> {
                // Wide alert eyes
                rect(5, 8, 3, 3, eyeBright)
                rect(6, 9, 1, 1, HudColors.VisorBg)
                rect(12, 8, 3, 3, eyeBright)
                rect(13, 9, 1, 1, HudColors.VisorBg)
                // Open mouth
                rect(9, 11, 2, 2, eyeAccent)
                // Flashing exclamation badge above antenna
                val flash = frame % 2 == 0
                val badgeBg = if (flash) HudColors.Approval else HudColors.Error
                rect(7, -7, 6, 1, badgeBg)
                rect(6, -6, 8, 7, badgeBg)
                rect(7, -7, 6, 8, badgeBg)
                glyph(BangGlyph, 8, -6, HudColors.OledBlack)
                // Corner alert brackets
                val bracket = if (flash) HudColors.Approval else HudColors.Error
                rect(-2, 2, 2, 1, bracket)
                rect(-2, 2, 1, 2, bracket)
                rect(20, 2, 2, 1, bracket)
                rect(21, 2, 1, 2, bracket)
            }

            AgentState.QUESTION_NEEDED -> {
                // Curious asymmetric eyes
                rect(5, 8, 3, 3, eyeBright)
                rect(6, 9, 1, 1, HudColors.VisorBg)
                rect(12, 9, 2, 2, eyeBright)
                rect(13, 9, 1, 1, eyeAccent)
                // Small 'o' mouth
                rect(9, 10, 2, 2, eyeAccent)
                rect(9, 11, 2, 1, HudColors.VisorBg)
                // Bobbing question mark glyph
                val qBob = intArrayOf(0, -1, -1, 0)[frame % 4]
                glyph(QuestionGlyph, 7, -7 + qBob, accent)
            }

            AgentState.SUCCESS -> {
                // Happy ^ ^ eyes
                rect(5, 9, 1, 1, eyeBright)
                rect(6, 8, 2, 1, eyeBright)
                rect(8, 9, 1, 1, eyeBright)
                rect(11, 9, 1, 1, eyeBright)
                rect(12, 8, 2, 1, eyeBright)
                rect(14, 9, 1, 1, eyeBright)
                // Big happy open smile
                rect(8, 10, 4, 1, eyeAccent)
                rect(8, 11, 4, 1, eyeAccent)
                rect(7, 10, 1, 1, eyeAccent)
                rect(12, 10, 1, 1, eyeAccent)
                // Crown + confetti
                glyph(CrownGlyph, 6, -6 + (if (frame % 2 == 0) 0 else -1), Color(0xFFFFD166))
                val confettiColors = listOf(HudColors.Idle, HudColors.Question, HudColors.ToolExec, Color(0xFFFFD166))
                val confettiSeeds = listOf(
                    Triple(-6, -4, 0), Triple(24, -3, 1), Triple(-9, 3, 2),
                    Triple(27, 5, 3), Triple(-4, -2, 1), Triple(22, -6, 0)
                )
                confettiSeeds.forEach { (cx, cy, ci) ->
                    val fall = (frame + ci * 2) % 5
                    rect(cx, cy + fall, 1, 2, confettiColors[ci % confettiColors.size])
                }
            }

            AgentState.ERROR -> {
                // X X eyes (3x3 diagonal cross)
                glyph(listOf("#.#", ".#.", "#.#"), 6, 8, HudColors.Error)
                glyph(listOf("#.#", ".#.", "#.#"), 11, 8, HudColors.Error)
                // Zigzag mouth
                rect(7, 11, 1, 1, eyeAccent)
                rect(8, 10, 1, 1, eyeAccent)
                rect(9, 11, 1, 1, eyeAccent)
                rect(10, 10, 1, 1, eyeAccent)
                rect(11, 11, 2, 1, eyeAccent)
                // Deterministic glitch slices
                val gShift = if (frame % 2 == 0) 2 else -2
                rect(4 + gShift, 7, 5, 1, HudColors.Error, 0.85f)
                rect(11 - gShift, 10, 4, 1, HudColors.Error, 0.85f)
                rect(2 - gShift, 12, 3, 1, HudColors.Error, 0.6f)
                // Smoke puffs
                if (frame % 3 != 0) {
                    rect(3, -2 - (frame % 2), 2, 2, Color(0xFF7A8899), 0.8f)
                    rect(15, -3 - ((frame + 1) % 2), 2, 2, Color(0xFF7A8899), 0.8f)
                }
            }
        }
    }
}
