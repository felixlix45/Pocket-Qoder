package com.pocketqoder.ui

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import com.pocketqoder.model.AgentState

internal object HudColors {
    val OledBlack = Color(0xFF000000)
    val Panel = Color(0xFF050A10)
    val PanelAlt = Color(0xFF09121C)
    val CodeBg = Color(0xFF060D16)
    val BorderDim = Color(0xFF223244)

    val TextPrimary = Color(0xFFF2F7FC)
    val TextSecondary = Color(0xFFB8C6D6)
    val TextMuted = Color(0xFF93A3B5)

    val Idle = Color(0xFF3DF5C8)
    val Thinking = Color(0xFFC98DFF)
    val ToolExec = Color(0xFF45C8FF)
    val Approval = Color(0xFFFFB020)
    val Question = Color(0xFFF87BD2)
    val Success = Color(0xFF45E87A)
    val Error = Color(0xFFFF5270)

    val ApproveFill = Color(0xFF3EE680)
    val Deny = Color(0xFFFF5A74)
    val AmberTemp = Color(0xFFFFB020)
    val WhiteGlow = Color(0xFFF4FFFD)
    val VisorBg = Color(0xFF050C15)
}

internal fun accentForState(state: AgentState): Color = when (state) {
    AgentState.IDLE -> HudColors.Idle
    AgentState.THINKING -> HudColors.Thinking
    AgentState.TOOL_EXEC -> HudColors.ToolExec
    AgentState.APPROVAL_NEEDED -> HudColors.Approval
    AgentState.QUESTION_NEEDED -> HudColors.Question
    AgentState.SUCCESS -> HudColors.Success
    AgentState.ERROR -> HudColors.Error
}

internal fun riskColor(riskLevel: String): Color = when (riskLevel.uppercase()) {
    "HIGH", "CRITICAL" -> HudColors.Error
    "LOW" -> HudColors.Success
    else -> HudColors.Approval
}

internal fun darkShade(color: Color, factor: Float): Color = Color(
    red = (color.red * factor).coerceIn(0f, 1f),
    green = (color.green * factor).coerceIn(0f, 1f),
    blue = (color.blue * factor).coerceIn(0f, 1f),
    alpha = 1f
)

@Composable
internal fun PocketOledTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = darkColorScheme(
            background = HudColors.OledBlack,
            onBackground = HudColors.TextPrimary,
            surface = HudColors.Panel,
            onSurface = HudColors.TextPrimary,
            surfaceVariant = HudColors.PanelAlt,
            onSurfaceVariant = HudColors.TextSecondary,
            primary = HudColors.Idle,
            onPrimary = HudColors.OledBlack,
            secondary = HudColors.ToolExec,
            onSecondary = HudColors.OledBlack,
            error = HudColors.Error,
            onError = HudColors.OledBlack,
            outline = HudColors.BorderDim
        ),
        content = content
    )
}

private class PixelNotchShape(private val cutPx: Float) : Shape {
    override fun createOutline(
        size: Size,
        layoutDirection: LayoutDirection,
        density: Density
    ): Outline {
        val w = size.width
        val h = size.height
        val cut = cutPx.coerceIn(0f, minOf(w, h) / 2f)
        val path = Path().apply {
            moveTo(cut, 0f)
            lineTo(w - cut, 0f)
            lineTo(w - cut, cut)
            lineTo(w, cut)
            lineTo(w, h - cut)
            lineTo(w - cut, h - cut)
            lineTo(w - cut, h)
            lineTo(cut, h)
            lineTo(cut, h - cut)
            lineTo(0f, h - cut)
            lineTo(0f, cut)
            lineTo(cut, cut)
            close()
        }
        return Outline.Generic(path)
    }
}

@Composable
internal fun rememberPixelNotchShape(): Shape {
    val density = LocalDensity.current
    val cutPx = with(density) { 4.dp.toPx() }
    return androidx.compose.runtime.remember(cutPx) { PixelNotchShape(cutPx) }
}

internal fun Modifier.wakeOnTouch(onInteraction: () -> Unit): Modifier = composed {
    val latest by rememberUpdatedState(onInteraction)
    this.pointerInput(Unit) {
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            latest()
        }
    }
}

internal fun formatTempC(temp: Float): String {
    val tenths = kotlin.math.round(temp * 10f).toInt()
    val sign = if (tenths < 0) "-" else ""
    val abs = kotlin.math.abs(tenths)
    return "$sign${abs / 10}.${abs % 10}°C"
}
