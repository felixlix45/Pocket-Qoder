package com.pocketqoder.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketqoder.model.AgentState
import com.pocketqoder.model.CompanionState
import com.pocketqoder.model.PairingConfig
import com.pocketqoder.model.SessionState

private val CompactShape = RoundedCornerShape(2.dp)

@Composable
fun PocketQoderApp(
    state: CompanionState,
    onPair: (PairingConfig) -> Unit,
    onUnpair: () -> Unit,
    onDecision: (String, Boolean, Boolean, Boolean) -> Unit,
    onAnswers: (String, Map<String, String>) -> Unit,
    onInterrupt: (String) -> Unit,
    onInteraction: () -> Unit,
    onModalVisibility: (Boolean) -> Unit,
    modifier: Modifier = Modifier
) {
    PocketOledTheme {
        var manualOpen by rememberSaveable { mutableStateOf(false) }
        var scannerOpen by rememberSaveable { mutableStateOf(false) }
        var manualOpenCount by remember { mutableIntStateOf(0) }
        var selectedSessionId by rememberSaveable { mutableStateOf<String?>(null) }

        val anyModalOpen = manualOpen || scannerOpen
        val latestModalVisibility by rememberUpdatedState(onModalVisibility)
        DisposableEffect(anyModalOpen) {
            if (anyModalOpen) {
                latestModalVisibility(true)
            }
            onDispose {
                if (anyModalOpen) {
                    latestModalVisibility(false)
                }
            }
        }

        val focusedSession = remember(state.sessions, selectedSessionId) {
            state.sessions.firstOrNull { it.sessionId == selectedSessionId }
                ?: state.sessions.firstOrNull { it.state != AgentState.IDLE }
                ?: state.sessions.firstOrNull()
        }

        Box(
            modifier = modifier
                .fillMaxSize()
                .background(HudColors.OledBlack)
        ) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .windowInsetsPadding(WindowInsets.safeDrawing)
                    .wakeOnTouch(onInteraction)
            ) {
                TopHudBar(
                    state = state,
                    onOpenPair = {
                        onInteraction()
                        manualOpenCount++
                        manualOpen = true
                    },
                    onOpenScanner = {
                        onInteraction()
                        scannerOpen = true
                    },
                    onUnpair = {
                        onInteraction()
                        onUnpair()
                    }
                )

                if (state.sessions.isNotEmpty()) {
                    SessionSwitcherStrip(
                        sessions = state.sessions,
                        focusedSessionId = focusedSession?.sessionId,
                        onSelect = { sessionId ->
                            onInteraction()
                            selectedSessionId = sessionId
                        }
                    )
                }

                val appError = state.error
                if (!appError.isNullOrBlank()) {
                    Text(
                        text = appError,
                        color = HudColors.Error,
                        fontSize = 11.sp,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(HudColors.Error.copy(alpha = 0.12f))
                            .padding(horizontal = 12.dp, vertical = 2.dp)
                            .testTag("app-error-banner")
                    )
                }

                BoxWithConstraints(
                    modifier = Modifier
                        .weight(1f, fill = true)
                        .fillMaxWidth()
                ) {
                    val sideBySide = maxWidth >= 520.dp && maxWidth > maxHeight
                    AmbientBody(
                        state = state,
                        session = focusedSession,
                        sideBySide = sideBySide,
                        onInterrupt = { sessionId ->
                            onInteraction()
                            onInterrupt(sessionId)
                        },
                        modifier = Modifier.fillMaxSize()
                    )
                }
            }

            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .windowInsetsPadding(WindowInsets.safeDrawing)
            ) {
                PendingOverlayHost(
                    state = state,
                    onDecision = onDecision,
                    onAnswers = onAnswers,
                    onInteraction = onInteraction,
                    modifier = Modifier.fillMaxSize()
                )
            }
        }

        if (manualOpen) {
            // Fresh dialog state per open so abandoned invalid input never concatenates into the next entry.
            key(manualOpenCount) {
                ManualPairingDialog(
                    initialUrl = state.paired?.url.orEmpty(),
                    onDismiss = { manualOpen = false },
                    onUseCamera = {
                        manualOpen = false
                        scannerOpen = true
                    },
                    onPair = onPair,
                    onInteraction = onInteraction
                )
            }
        }

        if (scannerOpen) {
            QrScannerModal(
                onDismiss = { scannerOpen = false },
                onManualEntry = {
                    manualOpenCount++
                    scannerOpen = false
                    manualOpen = true
                },
                onPair = onPair,
                onInteraction = onInteraction
            )
        }
    }
}

@Composable
private fun TopHudBar(
    state: CompanionState,
    onOpenPair: () -> Unit,
    onOpenScanner: () -> Unit,
    onUnpair: () -> Unit
) {
    val statusColor = when {
        state.connected -> HudColors.Success
        state.paired != null -> HudColors.AmberTemp
        else -> HudColors.TextMuted
    }
    val overheat = state.batteryTemperatureC > 40f
    val batteryColor = if (overheat) HudColors.AmberTemp else HudColors.TextPrimary
    val percentLabel = if (state.batteryPercent >= 0) "${state.batteryPercent}%" else "--%"

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 50.dp)
            .padding(horizontal = 10.dp, vertical = 4.dp)
            .semantics { contentDescription = "Connection ${state.connectionStatus}" },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        Row(
            modifier = Modifier
                .weight(1f, fill = true)
                .background(HudColors.Panel, CompactShape)
                .border(1.dp, HudColors.BorderDim, CompactShape)
                .padding(horizontal = 8.dp, vertical = 5.dp)
                .testTag("connection-pill"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            Box(
                modifier = Modifier
                    .size(8.dp)
                    .background(statusColor, CompactShape)
            )
            Text(
                text = state.connectionStatus,
                color = statusColor,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .weight(1f, fill = false)
                    .testTag("connection-status-text")
            )
        }

        Column(
            modifier = Modifier
                .background(HudColors.Panel, CompactShape)
                .border(1.dp, if (overheat) HudColors.AmberTemp else HudColors.BorderDim, CompactShape)
                .padding(horizontal = 7.dp, vertical = 2.dp)
                .testTag("battery-pill"),
            horizontalAlignment = Alignment.End
        ) {
            Text(
                text = percentLabel,
                color = batteryColor,
                fontSize = 12.sp,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace,
                maxLines = 1,
                modifier = Modifier.testTag("battery-percent-text")
            )
            Text(
                text = formatTempC(state.batteryTemperatureC),
                color = if (overheat) HudColors.AmberTemp else HudColors.TextSecondary,
                fontSize = 10.sp,
                fontFamily = FontFamily.Monospace,
                maxLines = 1,
                modifier = Modifier.testTag("battery-temp-text")
            )
        }

        OutlinedButton(
            onClick = onOpenPair,
            shape = CompactShape,
            border = androidx.compose.foundation.BorderStroke(1.dp, HudColors.ToolExec),
            colors = ButtonDefaults.outlinedButtonColors(contentColor = HudColors.ToolExec),
            contentPadding = PaddingValues(horizontal = 9.dp, vertical = 0.dp),
            modifier = Modifier
                .height(42.dp)
                .testTag("pair-button")
        ) {
            Text("Pair", fontSize = 12.sp, fontWeight = FontWeight.Bold, maxLines = 1, softWrap = false)
        }

        OutlinedButton(
            onClick = onOpenScanner,
            shape = CompactShape,
            border = androidx.compose.foundation.BorderStroke(1.dp, HudColors.Question),
            colors = ButtonDefaults.outlinedButtonColors(contentColor = HudColors.Question),
            contentPadding = PaddingValues(horizontal = 9.dp, vertical = 0.dp),
            modifier = Modifier
                .height(42.dp)
                .testTag("scan-qr-button")
        ) {
            Text("Scan QR", fontSize = 12.sp, fontWeight = FontWeight.Bold, maxLines = 1, softWrap = false)
        }

        if (state.paired != null) {
            Button(
                onClick = onUnpair,
                shape = CompactShape,
                colors = ButtonDefaults.buttonColors(
                    containerColor = HudColors.Deny.copy(alpha = 0.18f),
                    contentColor = HudColors.Deny
                ),
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                modifier = Modifier
                    .height(42.dp)
                    .testTag("unpair-button")
            ) {
                Text("Unpair", fontSize = 12.sp, fontWeight = FontWeight.Bold, maxLines = 1, softWrap = false)
            }
        }
    }
}

@Composable
private fun SessionSwitcherStrip(
    sessions: List<SessionState>,
    focusedSessionId: String?,
    onSelect: (String) -> Unit
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 10.dp, vertical = 2.dp)
            .testTag("session-switcher"),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        sessions.forEach { session ->
            val isFocused = session.sessionId == focusedSessionId
            val accent = accentForState(session.state)
            val label = session.repoName.ifBlank { session.sessionId }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier
                    .clip(CompactShape)
                    .background(if (isFocused) accent.copy(alpha = 0.16f) else HudColors.Panel)
                    .border(1.dp, if (isFocused) accent else HudColors.BorderDim, CompactShape)
                    .clickable { onSelect(session.sessionId) }
                    .semantics { this.selected = isFocused }
                    .padding(horizontal = 8.dp, vertical = 5.dp)
                    .testTag("session-chip-${session.sessionId}")
            ) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .background(accent, CompactShape)
                )
                Text(
                    text = label,
                    color = if (isFocused) HudColors.TextPrimary else HudColors.TextSecondary,
                    fontSize = 11.sp,
                    fontWeight = if (isFocused) FontWeight.Bold else FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.widthIn(max = 130.dp)
                )
                Text(
                    text = session.state.name,
                    color = accent,
                    fontSize = 9.sp,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1
                )
            }
        }
    }
}

@Composable
private fun AmbientBody(
    state: CompanionState,
    session: SessionState?,
    sideBySide: Boolean,
    onInterrupt: (String) -> Unit,
    modifier: Modifier = Modifier
) {
    val petState = session?.state ?: if (state.error != null) AgentState.ERROR else AgentState.IDLE
    val accent = accentForState(petState)
    val subagents = session?.activeSubagents ?: 0

    val petPane: @Composable (Modifier) -> Unit = { paneModifier ->
        Box(
            modifier = paneModifier
                .fillMaxSize()
                .background(HudColors.OledBlack)
                .testTag("pet-stage-container")
        ) {
            PixelPetStage(
                state = petState,
                activeSubagents = subagents,
                dimmed = state.dimmed,
                modifier = Modifier
                    .fillMaxSize()
                    .padding(horizontal = 8.dp, vertical = 6.dp)
            )

            Row(
                modifier = Modifier
                    .align(Alignment.TopStart)
                    .padding(start = 10.dp, top = 6.dp)
                    .background(HudColors.OledBlack.copy(alpha = 0.85f), CompactShape)
                    .border(1.dp, accent.copy(alpha = 0.65f), CompactShape)
                    .padding(horizontal = 7.dp, vertical = 3.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Text(
                    text = petState.name,
                    color = accent,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Bold,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    modifier = Modifier.testTag("agent-state-label")
                )
            }

            if (subagents > 0) {
                Text(
                    text = "$subagents clones",
                    color = HudColors.Idle,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    fontFamily = FontFamily.Monospace,
                    modifier = Modifier
                        .align(Alignment.BottomStart)
                        .padding(start = 12.dp, bottom = 8.dp)
                        .testTag("clone-count-label")
                )
            }
        }
    }

    val infoPane: @Composable (Modifier) -> Unit = { paneModifier ->
        BoxWithConstraints(modifier = paneModifier) {
            SessionTelemetryCard(
                state = state,
                session = session,
                compact = maxHeight < 250.dp,
                onInterrupt = onInterrupt,
                modifier = Modifier.fillMaxWidth()
            )
        }
    }

    if (sideBySide) {
        Row(
            modifier = modifier.padding(horizontal = 10.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            petPane(Modifier.weight(0.95f).fillMaxHeight())
            infoPane(
                Modifier
                    .weight(1.05f)
                    .fillMaxHeight()
                    .widthIn(max = 620.dp)
            )
        }
    } else {
        Column(
            modifier = modifier.padding(horizontal = 10.dp, vertical = 4.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            petPane(Modifier.weight(1f).fillMaxWidth())
            infoPane(Modifier.fillMaxWidth())
        }
    }
}

@Composable
private fun SessionTelemetryCard(
    state: CompanionState,
    session: SessionState?,
    compact: Boolean,
    onInterrupt: (String) -> Unit,
    modifier: Modifier = Modifier
) {
    val shape = rememberPixelNotchShape()
    val accent = accentForState(session?.state ?: AgentState.IDLE)

    Column(
        modifier = modifier
            .clip(shape)
            .background(HudColors.Panel)
            .border(1.dp, HudColors.BorderDim, shape)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = if (compact) 5.dp else 8.dp)
            .testTag("telemetry-card"),
        verticalArrangement = Arrangement.spacedBy(if (compact) 3.dp else 5.dp)
    ) {
        if (session == null) {
            Text(
                text = "NO ACTIVE SESSIONS",
                color = HudColors.TextSecondary,
                fontSize = 12.sp,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace,
                modifier = Modifier.testTag("no-sessions-title")
            )
            Text(
                text = if (state.paired != null) {
                    "Bridge configured (${state.paired.url}). Waiting for an agent session to report in."
                } else {
                    "Use the Pair or Scan QR controls above to connect to your trusted bridge."
                },
                color = HudColors.TextMuted,
                fontSize = 12.sp,
                lineHeight = 17.sp,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.testTag("no-sessions-hint")
            )
            if (state.paired != null) {
                Text(
                    text = state.paired.url,
                    color = HudColors.ToolExec,
                    fontSize = 11.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag("paired-url-text")
                )
            }
            return@Column
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Text(
                text = session.repoName.ifBlank { session.sessionId },
                color = HudColors.TextPrimary,
                fontSize = 15.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .weight(1f, fill = false)
                    .testTag("ambient-repo-name")
            )
            Spacer(modifier = Modifier.weight(1f))
            Text(
                text = session.capabilities.mode,
                color = HudColors.TextMuted,
                fontSize = 10.sp,
                fontFamily = FontFamily.Monospace,
                maxLines = 1,
                modifier = Modifier.testTag("capability-mode-text")
            )
        }

        Text(
            text = session.taskSummary.ifBlank { "Standing by for agent activity" },
            color = HudColors.TextSecondary,
            fontSize = if (compact) 12.sp else 13.sp,
            lineHeight = if (compact) 15.sp else 18.sp,
            maxLines = if (compact) 1 else 3,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.testTag("task-summary-text")
        )

        val tool = session.activeTool
        if (tool != null) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(HudColors.CodeBg, CompactShape)
                    .border(1.dp, HudColors.ToolExec.copy(alpha = 0.4f), CompactShape)
                    .padding(horizontal = 8.dp, vertical = if (compact) 2.dp else 4.dp)
            ) {
                Text(
                    text = "TOOL ${tool.name}",
                    color = HudColors.ToolExec,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Bold,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag("active-tool-name")
                )
                if (tool.detail.isNotBlank()) {
                    Text(
                        text = tool.detail,
                        color = HudColors.TextSecondary,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = if (compact) 1 else 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.testTag("active-tool-detail")
                    )
                }
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            CounterCell(label = "CLONES", value = "${session.activeSubagents}", accent = HudColors.Idle, tag = "stat-subagents", compact = compact, modifier = Modifier.weight(1f))
            CounterCell(label = "FILES", value = "${session.filesChanged}", accent = HudColors.ToolExec, tag = "stat-files", compact = compact, modifier = Modifier.weight(1f))
            CounterCell(label = "TASKS", value = "${session.activeTasks}", accent = accent, tag = "stat-tasks", compact = compact, modifier = Modifier.weight(1f))
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Text(
                text = "SESSION ${session.sessionId}",
                color = HudColors.TextMuted,
                fontSize = 10.sp,
                fontFamily = FontFamily.Monospace,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = true)
            )
            if (isSessionStopCapable(session.capabilities.mode, session.capabilities.canInterrupt)) {
                OutlinedButton(
                    onClick = { onInterrupt(session.sessionId) },
                    shape = CompactShape,
                    border = androidx.compose.foundation.BorderStroke(1.dp, HudColors.Error),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = HudColors.Error),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 0.dp),
                    modifier = Modifier
                        .heightIn(min = if (compact) 32.dp else 40.dp)
                        .testTag("session-stop-button")
                ) {
                    Text("STOP", fontSize = 12.sp, fontWeight = FontWeight.Bold, fontFamily = FontFamily.Monospace, maxLines = 1)
                }
            }
        }
    }
}

@Composable
private fun CounterCell(
    label: String,
    value: String,
    accent: Color,
    tag: String,
    compact: Boolean,
    modifier: Modifier = Modifier
) {
    Column(
        modifier = modifier
            .background(HudColors.PanelAlt, CompactShape)
            .border(1.dp, HudColors.BorderDim, CompactShape)
            .padding(horizontal = 8.dp, vertical = if (compact) 2.dp else 4.dp)
            .testTag(tag)
    ) {
        Text(
            text = value,
            color = accent,
            fontSize = if (compact) 14.sp else 16.sp,
            fontWeight = FontWeight.Bold,
            fontFamily = FontFamily.Monospace,
            maxLines = 1
        )
        Text(
            text = label,
            color = HudColors.TextMuted,
            fontSize = 9.sp,
            fontWeight = FontWeight.SemiBold,
            fontFamily = FontFamily.Monospace,
            maxLines = 1
        )
    }
}
