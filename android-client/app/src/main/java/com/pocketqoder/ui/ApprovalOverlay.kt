package com.pocketqoder.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pocketqoder.model.ApprovalCard
import com.pocketqoder.model.CompanionState
import com.pocketqoder.model.Question
import com.pocketqoder.model.QuestionOption
import org.json.JSONArray
import org.json.JSONObject

internal fun isSessionStopCapable(mode: String, canInterrupt: Boolean): Boolean {
    return canInterrupt &&
        !mode.equals("HTTP_HOOKS", ignoreCase = true) &&
        !mode.equals("MOCK", ignoreCase = true)
}

@Composable
internal fun PendingOverlayHost(
    state: CompanionState,
    onDecision: (String, Boolean, Boolean, Boolean) -> Unit,
    onAnswers: (String, Map<String, String>) -> Unit,
    onInteraction: () -> Unit,
    modifier: Modifier = Modifier
) {
    val head = state.pendingApprovals.firstOrNull() ?: return
    var locallySubmitted by remember { mutableStateOf(setOf<String>()) }

    LaunchedEffect(state.pendingApprovals) {
        val liveIds = state.pendingApprovals.mapTo(HashSet()) { it.requestId }
        if (locallySubmitted.any { it !in liveIds }) {
            locallySubmitted = locallySubmitted.filterTo(HashSet()) { it in liveIds }
        }
    }

    // Background-only scrim (no clickable/pointerInput) neither merges child tags nor steals touches from session chips.
    Box(
        modifier = modifier
            .fillMaxSize()
            .background(Color.Black.copy(alpha = 0.86f)),
        contentAlignment = Alignment.BottomCenter
    ) {
        key(head.requestId) {
            val markSubmitted = {
                if (!locallySubmitted.contains(head.requestId)) {
                    locallySubmitted = locallySubmitted + head.requestId
                }
            }
            if (head.questions.isNotEmpty()) {
                QuestionPanel(
                    state = state,
                    card = head,
                    isSubmitted = locallySubmitted.contains(head.requestId) ||
                        head.requestId in state.submittedRequestIds,
                    onMarkSubmitted = markSubmitted,
                    onDecision = onDecision,
                    onAnswers = onAnswers,
                    onInteraction = onInteraction
                )
            } else {
                ToolApprovalPanel(
                    state = state,
                    card = head,
                    isSubmitted = locallySubmitted.contains(head.requestId) ||
                        head.requestId in state.submittedRequestIds,
                    onMarkSubmitted = markSubmitted,
                    onDecision = onDecision,
                    onInteraction = onInteraction
                )
            }
        }
    }
}

@Composable
private fun PanelShell(
    accent: Color,
    header: @Composable () -> Unit,
    body: @Composable () -> Unit,
    footer: @Composable () -> Unit
) {
    val panelShape = rememberPixelNotchShape()
    val slideY = remember { Animatable(18f) }
    LaunchedEffect(Unit) { slideY.animateTo(0f, animationSpec = tween(durationMillis = 160)) }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .padding(start = 6.dp, end = 6.dp, top = 10.dp, bottom = 4.dp),
        contentAlignment = Alignment.BottomCenter
    ) {
        Column(
            modifier = Modifier
                .widthIn(max = 920.dp)
                .fillMaxWidth()
                .fillMaxHeight()
                .graphicsLayer { translationY = slideY.value }
                .clip(panelShape)
                .background(HudColors.Panel)
                .border(width = 2.dp, color = accent, shape = panelShape)
                .padding(horizontal = 10.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            header()
            Column(
                modifier = Modifier
                    .weight(1f, fill = true)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                body()
            }
            footer()
        }
    }
}

@Composable
private fun OwnerRepoChip(repoLabel: String, sessionId: String, accent: Color) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        Box(
            modifier = Modifier
                .background(HudColors.PanelAlt, RoundedCornerShape(2.dp))
                .border(1.dp, accent.copy(alpha = 0.6f), RoundedCornerShape(2.dp))
                .padding(horizontal = 7.dp, vertical = 2.dp)
        ) {
            Text(
                text = repoLabel,
                color = HudColors.TextPrimary,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .widthIn(max = 200.dp)
                    .testTag("approval-owner-repo")
            )
        }
        if (repoLabel != sessionId) {
            Text(
                text = sessionId,
                color = HudColors.TextMuted,
                fontSize = 11.sp,
                fontFamily = FontFamily.Monospace,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 110.dp)
            )
        }
    }
}

@Composable
private fun QueueHeadBadges(totalPending: Int, accent: Color) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        modifier = Modifier.testTag("approval-head-badge")
    ) {
        Box(
            modifier = Modifier
                .background(accent, RoundedCornerShape(2.dp))
                .padding(horizontal = 6.dp, vertical = 2.dp)
        ) {
            Text(
                text = "HEAD",
                color = HudColors.OledBlack,
                fontSize = 10.sp,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace
            )
        }
        if (totalPending > 1) {
            val extra = totalPending - 1
            Box(
                modifier = Modifier
                    .background(HudColors.Approval.copy(alpha = 0.14f), RoundedCornerShape(2.dp))
                    .border(1.dp, HudColors.Approval, RoundedCornerShape(2.dp))
                    .padding(horizontal = 7.dp, vertical = 2.dp)
            ) {
                Text(
                    text = "+$extra more pending",
                    color = HudColors.Approval,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    softWrap = false,
                    modifier = Modifier.testTag("more-pending-text")
                )
            }
        }
    }
}

@Composable
private fun ToolApprovalPanel(
    state: CompanionState,
    card: ApprovalCard,
    isSubmitted: Boolean,
    onMarkSubmitted: () -> Unit,
    onDecision: (String, Boolean, Boolean, Boolean) -> Unit,
    onInteraction: () -> Unit
) {
    val ownerSession = state.sessions.firstOrNull { it.sessionId == card.sessionId }
    val repoLabel = ownerSession?.repoName?.takeIf { it.isNotBlank() } ?: card.sessionId
    val canAct = state.connected && !isSubmitted
    val accent = riskColor(card.riskLevel)
    var allowForSession by rememberSaveable(card.requestId) { mutableStateOf(false) }

    val canDenyStop = ownerSession?.let { session ->
        isSessionStopCapable(session.capabilities.mode, session.capabilities.canInterrupt)
    } ?: false

    PanelShell(
        accent = accent,
        header = {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Box(
                    modifier = Modifier
                        .background(accent.copy(alpha = 0.16f), RoundedCornerShape(2.dp))
                        .border(1.dp, accent, RoundedCornerShape(2.dp))
                        .padding(horizontal = 7.dp, vertical = 2.dp)
                ) {
                    Text(
                        text = "RISK ${card.riskLevel.uppercase()}",
                        color = accent,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Bold,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        softWrap = false
                    )
                }
                Text(
                    text = card.actionType,
                    color = HudColors.TextSecondary,
                    fontSize = 11.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                QueueHeadBadges(totalPending = state.pendingApprovals.size, accent = HudColors.Approval)
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                OwnerRepoChip(repoLabel = repoLabel, sessionId = card.sessionId, accent = accent)
                Spacer(modifier = Modifier.weight(1f))
                if (!canAct) {
                    Text(
                        text = if (!state.connected) "OFFLINE — LOCKED" else "SENT — AWAITING DISMISSAL",
                        color = if (!state.connected) HudColors.Error else HudColors.Approval,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.Bold,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        softWrap = false
                    )
                }
            }

            Text(
                text = card.title,
                color = HudColors.TextPrimary,
                fontSize = 16.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.fillMaxWidth()
            )
        },
        body = {
            SelectionContainer {
                Text(
                    text = card.preview,
                    color = HudColors.TextPrimary,
                    fontSize = 13.sp,
                    lineHeight = 18.sp,
                    fontFamily = FontFamily.Monospace,
                    softWrap = true,
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(HudColors.CodeBg, RoundedCornerShape(2.dp))
                        .border(1.dp, HudColors.BorderDim, RoundedCornerShape(2.dp))
                        .padding(horizontal = 10.dp, vertical = 8.dp)
                        .testTag("approval-preview-text")
                )
            }

            if (card.supportsSessionAllow) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(HudColors.PanelAlt, RoundedCornerShape(2.dp))
                        .border(1.dp, HudColors.ToolExec.copy(alpha = 0.5f), RoundedCornerShape(2.dp))
                        .padding(horizontal = 8.dp, vertical = 4.dp)
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 40.dp)
                            .toggleable(
                                value = allowForSession,
                                enabled = canAct,
                                role = Role.Checkbox,
                                onValueChange = { checked ->
                                    if (canAct) {
                                        onInteraction()
                                        allowForSession = checked
                                    }
                                }
                            )
                            .testTag("session-allow-row")
                    ) {
                        Checkbox(
                            checked = allowForSession,
                            onCheckedChange = null,
                            enabled = canAct,
                            colors = CheckboxDefaults.colors(
                                checkedColor = HudColors.ToolExec,
                                uncheckedColor = HudColors.TextSecondary,
                                checkmarkColor = HudColors.OledBlack,
                                disabledCheckedColor = HudColors.ToolExec.copy(alpha = 0.4f),
                                disabledUncheckedColor = HudColors.TextMuted
                            )
                        )
                        Spacer(modifier = Modifier.width(6.dp))
                        Text(
                            text = "Allow for session",
                            color = if (canAct) HudColors.TextPrimary else HudColors.TextMuted,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold
                        )
                    }
                    if (!card.sessionAllowPreview.isNullOrBlank()) {
                        Text(
                            text = card.sessionAllowPreview.orEmpty(),
                            color = HudColors.ToolExec,
                            fontSize = 12.sp,
                            fontFamily = FontFamily.Monospace,
                            softWrap = true,
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(start = 6.dp, bottom = 4.dp)
                                .testTag("session-allow-scope")
                        )
                    }
                }
            }
        },
        footer = {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Button(
                        onClick = {
                            if (!canAct) return@Button
                            onInteraction()
                            onMarkSubmitted()
                            onDecision(card.requestId, true, allowForSession, false)
                        },
                        enabled = canAct,
                        shape = RoundedCornerShape(2.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = HudColors.ApproveFill,
                            contentColor = HudColors.OledBlack,
                            disabledContainerColor = HudColors.ApproveFill.copy(alpha = 0.18f),
                            disabledContentColor = HudColors.TextMuted
                        ),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 48.dp)
                            .testTag("approve-button")
                    ) {
                        Text("Approve", fontWeight = FontWeight.Bold, fontSize = 14.sp, maxLines = 1, softWrap = false)
                    }

                    OutlinedButton(
                        onClick = {
                            if (!canAct) return@OutlinedButton
                            onInteraction()
                            onMarkSubmitted()
                            onDecision(card.requestId, false, false, false)
                        },
                        enabled = canAct,
                        shape = RoundedCornerShape(2.dp),
                        border = BorderStroke(2.dp, if (canAct) HudColors.Deny else HudColors.BorderDim),
                        colors = ButtonDefaults.outlinedButtonColors(
                            contentColor = HudColors.Deny,
                            disabledContentColor = HudColors.TextMuted
                        ),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 48.dp)
                            .testTag("deny-button")
                    ) {
                        Text("Deny", fontWeight = FontWeight.Bold, fontSize = 14.sp, maxLines = 1, softWrap = false)
                    }

                    if (canDenyStop) {
                        Button(
                            onClick = {
                                if (!canAct) return@Button
                                onInteraction()
                                onMarkSubmitted()
                                onDecision(card.requestId, false, false, true)
                            },
                            enabled = canAct,
                            shape = RoundedCornerShape(2.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = HudColors.Deny,
                                contentColor = HudColors.OledBlack,
                                disabledContainerColor = HudColors.Deny.copy(alpha = 0.18f),
                                disabledContentColor = HudColors.TextMuted
                            ),
                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                            modifier = Modifier
                                .weight(1.15f)
                                .heightIn(min = 48.dp)
                                .testTag("deny-stop-button")
                        ) {
                            Text("Deny & Stop", fontWeight = FontWeight.Bold, fontSize = 13.sp, maxLines = 1, softWrap = false)
                        }
                    }
                }

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(18.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    if (canAct) {
                        Text(
                            text = "[VOL+] APPROVE",
                            color = HudColors.ApproveFill,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            fontFamily = FontFamily.Monospace,
                            maxLines = 1,
                            modifier = Modifier.testTag("vol-up-hint")
                        )
                        Text(
                            text = "[VOL-] DENY",
                            color = HudColors.Deny,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            fontFamily = FontFamily.Monospace,
                            maxLines = 1,
                            modifier = Modifier.testTag("vol-down-hint")
                        )
                    } else {
                        Text(
                            text = if (!state.connected) {
                                "Offline — reconnect to decide on this request"
                            } else {
                                "Decision sent — waiting for actual bridge dismissal"
                            },
                            color = if (!state.connected) HudColors.Error else HudColors.Approval,
                            fontSize = 11.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.testTag("decision-lock-status")
                        )
                    }
                }
            }
        }
    )
}

private fun decodeSelections(json: String): Map<Int, List<String>> {
    val result = HashMap<Int, List<String>>()
    runCatching {
        val arr = JSONArray(json)
        for (i in 0 until arr.length()) {
            val inner = arr.optJSONArray(i) ?: continue
            val labels = ArrayList<String>()
            for (j in 0 until inner.length()) {
                val s = inner.optString(j, "")
                if (s.isNotEmpty()) labels.add(s)
            }
            result[i] = labels
        }
    }
    return result
}

private fun encodeSelections(map: Map<Int, List<String>>): String {
    val outer = JSONArray()
    val maxIndex = map.keys.maxOrNull() ?: -1
    for (i in 0..maxIndex) {
        val inner = JSONArray()
        map[i].orEmpty().forEach { inner.put(it) }
        outer.put(inner)
    }
    return outer.toString()
}

private fun decodeCustom(json: String): Map<Int, String> {
    val result = HashMap<Int, String>()
    runCatching {
        val obj = JSONObject(json)
        val keys = obj.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            val idx = key.toIntOrNull() ?: continue
            val value = obj.optString(key, "")
            if (value.isNotEmpty()) result[idx] = value
        }
    }
    return result
}

private fun encodeCustom(map: Map<Int, String>): String {
    val obj = JSONObject()
    map.forEach { (idx, value) ->
        if (value.isNotEmpty()) obj.put(idx.toString(), value)
    }
    return obj.toString()
}

@Composable
private fun QuestionPanel(
    state: CompanionState,
    card: ApprovalCard,
    isSubmitted: Boolean,
    onMarkSubmitted: () -> Unit,
    onDecision: (String, Boolean, Boolean, Boolean) -> Unit,
    onAnswers: (String, Map<String, String>) -> Unit,
    onInteraction: () -> Unit
) {
    val ownerSession = state.sessions.firstOrNull { it.sessionId == card.sessionId }
    val repoLabel = ownerSession?.repoName?.takeIf { it.isNotBlank() } ?: card.sessionId
    val canAct = state.connected && !isSubmitted
    val accent = HudColors.Question

    // Serialized as JSON strings so rememberSaveable survives recreation and resets per requestId.
    var selectionJson by rememberSaveable(card.requestId) { mutableStateOf("[]") }
    var customJson by rememberSaveable(card.requestId) { mutableStateOf("{}") }

    val selectedByIndex = remember(selectionJson) { decodeSelections(selectionJson) }
    val customByIndex = remember(customJson) { decodeCustom(customJson) }

    val resolvedAnswers: Map<String, String> = remember(card.requestId, selectedByIndex, customByIndex, card.questions) {
        buildMap {
            card.questions.forEachIndexed { idx, q ->
                val custom = customByIndex[idx].orEmpty().trim()
                val orderedLabels = q.options.map { it.label }
                    .filter { it in selectedByIndex[idx].orEmpty() }
                    .distinct()
                val value = if (custom.isNotEmpty()) custom else orderedLabels.joinToString(", ")
                put(q.question, value)
            }
        }
    }
    val allNonBlank = card.questions.isNotEmpty() &&
        card.questions.all { q -> resolvedAnswers[q.question].orEmpty().isNotBlank() }

    PanelShell(
        accent = accent,
        header = {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Text(
                    text = card.title.ifBlank { "Agent questions" },
                    color = HudColors.TextPrimary,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false)
                )
                Spacer(modifier = Modifier.weight(1f))
                QueueHeadBadges(totalPending = state.pendingApprovals.size, accent = accent)
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                OwnerRepoChip(repoLabel = repoLabel, sessionId = card.sessionId, accent = accent)
                Spacer(modifier = Modifier.weight(1f))
                Text(
                    text = "QUESTION MODE",
                    color = accent,
                    fontSize = 10.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    softWrap = false
                )
            }
        },
        body = {
            if (card.preview.isNotBlank()) {
                Text(
                    text = card.preview,
                    color = HudColors.TextSecondary,
                    fontSize = 12.sp,
                    fontFamily = FontFamily.Monospace,
                    softWrap = true,
                    modifier = Modifier.fillMaxWidth()
                )
            }
            card.questions.forEachIndexed { index, q ->
                key(card.requestId, index) {
                    QuestionBlock(
                        question = q,
                        index = index,
                        selectedLabels = selectedByIndex[index].orEmpty(),
                        customText = customByIndex[index].orEmpty(),
                        canAct = canAct,
                        accent = accent,
                        onSelectSingle = { label ->
                            if (canAct) {
                                onInteraction()
                                selectionJson = encodeSelections(selectedByIndex + (index to listOf(label)))
                                customJson = encodeCustom(customByIndex - index)
                            }
                        },
                        onToggleMulti = { label ->
                            if (canAct) {
                                onInteraction()
                                val current = selectedByIndex[index].orEmpty()
                                val next = if (label in current) {
                                    current.filter { it != label }
                                } else {
                                    (current + label).distinct()
                                }
                                selectionJson = encodeSelections(selectedByIndex + (index to next))
                                customJson = encodeCustom(customByIndex - index)
                            }
                        },
                        onCustomChange = { value ->
                            if (canAct) {
                                onInteraction()
                                customJson = encodeCustom(
                                    if (value.isEmpty()) customByIndex - index else customByIndex + (index to value)
                                )
                                if (value.isNotBlank() && selectedByIndex[index].isNullOrEmpty().not()) {
                                    selectionJson = encodeSelections(selectedByIndex + (index to emptyList()))
                                }
                            }
                        },
                        onInteraction = onInteraction
                    )
                    if (index != card.questions.lastIndex) {
                        Spacer(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(1.dp)
                                .background(HudColors.BorderDim)
                        )
                    }
                }
            }
        },
        footer = {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                Text(
                    text = when {
                        !state.connected -> "Offline — reconnect to answer or cancel"
                        isSubmitted -> "Submitted — waiting for actual bridge dismissal"
                        !allNonBlank -> "Answer every question (chip or custom text) to submit"
                        else -> "All questions answered — ready to send"
                    },
                    color = when {
                        !canAct -> if (!state.connected) HudColors.Error else HudColors.Approval
                        !allNonBlank -> HudColors.TextSecondary
                        else -> HudColors.Success
                    },
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag("question-submit-status")
                )

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    OutlinedButton(
                        onClick = {
                            if (!canAct) return@OutlinedButton
                            onInteraction()
                            onMarkSubmitted()
                            onDecision(card.requestId, false, false, false)
                        },
                        enabled = canAct,
                        shape = RoundedCornerShape(2.dp),
                        border = BorderStroke(2.dp, if (canAct) HudColors.Deny else HudColors.BorderDim),
                        colors = ButtonDefaults.outlinedButtonColors(
                            contentColor = HudColors.Deny,
                            disabledContentColor = HudColors.TextMuted
                        ),
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                        modifier = Modifier
                            .heightIn(min = 48.dp)
                            .widthIn(min = 104.dp)
                            .testTag("cancel-questions-button")
                    ) {
                        Text("Cancel", fontWeight = FontWeight.Bold, fontSize = 14.sp, maxLines = 1, softWrap = false)
                    }

                    Button(
                        onClick = {
                            if (!canAct || !allNonBlank) return@Button
                            onInteraction()
                            onMarkSubmitted()
                            onAnswers(card.requestId, LinkedHashMap(resolvedAnswers))
                        },
                        enabled = canAct && allNonBlank,
                        shape = RoundedCornerShape(2.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = accent,
                            contentColor = HudColors.OledBlack,
                            disabledContainerColor = accent.copy(alpha = 0.18f),
                            disabledContentColor = HudColors.TextMuted
                        ),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 48.dp)
                            .testTag("submit-answers-button")
                    ) {
                        Text("Submit answers", fontWeight = FontWeight.Bold, fontSize = 14.sp, maxLines = 1, softWrap = false)
                    }
                }
            }
        }
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun QuestionBlock(
    question: Question,
    index: Int,
    selectedLabels: List<String>,
    customText: String,
    canAct: Boolean,
    accent: Color,
    onSelectSingle: (String) -> Unit,
    onToggleMulti: (String) -> Unit,
    onCustomChange: (String) -> Unit,
    onInteraction: () -> Unit
) {
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(5.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            if (question.header.isNotBlank()) {
                Box(
                    modifier = Modifier
                        .background(accent.copy(alpha = 0.15f), RoundedCornerShape(2.dp))
                        .border(1.dp, accent, RoundedCornerShape(2.dp))
                        .padding(horizontal = 6.dp, vertical = 1.dp)
                ) {
                    Text(
                        text = question.header,
                        color = accent,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1
                    )
                }
            }
            Text(
                text = if (question.multiSelect) "Multi-select" else "Choose one",
                color = HudColors.TextMuted,
                fontSize = 11.sp,
                fontFamily = FontFamily.Monospace,
                maxLines = 1
            )
        }

        Text(
            text = question.question,
            color = HudColors.TextPrimary,
            fontSize = 14.sp,
            fontWeight = FontWeight.SemiBold,
            softWrap = true,
            modifier = Modifier.fillMaxWidth()
        )

        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            question.options.forEachIndexed { optIndex, option ->
                OptionChip(
                    option = option,
                    selected = option.label in selectedLabels,
                    enabled = canAct,
                    multiSelect = question.multiSelect,
                    accent = accent,
                    tag = "question-option-$index-$optIndex",
                    onClick = {
                        if (question.multiSelect) onToggleMulti(option.label) else onSelectSingle(option.label)
                    }
                )
            }
        }

        // Plain-text metadata for selected options only; never renders HTML or markup.
        val chosenOptions = question.options.filter { it.label in selectedLabels }
        chosenOptions.forEach { option ->
            if (option.description.isNotBlank()) {
                Text(
                    text = option.description,
                    color = HudColors.TextSecondary,
                    fontSize = 12.sp,
                    softWrap = true,
                    modifier = Modifier.fillMaxWidth()
                )
            }
            if (!option.preview.isNullOrBlank()) {
                Text(
                    text = option.preview.orEmpty(),
                    color = HudColors.ToolExec,
                    fontSize = 11.sp,
                    fontFamily = FontFamily.Monospace,
                    softWrap = true,
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(HudColors.CodeBg, RoundedCornerShape(2.dp))
                        .border(1.dp, HudColors.BorderDim, RoundedCornerShape(2.dp))
                        .padding(6.dp)
                )
            }
        }

        OutlinedTextField(
            value = customText,
            onValueChange = onCustomChange,
            enabled = canAct,
            singleLine = true,
            label = { Text("Custom answer", fontSize = 12.sp) },
            placeholder = { Text("Type custom text", fontSize = 12.sp, color = HudColors.TextMuted) },
            textStyle = TextStyle(
                color = HudColors.TextPrimary,
                fontSize = 13.sp
            ),
            shape = RoundedCornerShape(2.dp),
            colors = OutlinedTextFieldDefaults.colors(
                focusedTextColor = HudColors.TextPrimary,
                unfocusedTextColor = HudColors.TextPrimary,
                focusedBorderColor = accent,
                unfocusedBorderColor = HudColors.BorderDim,
                focusedLabelColor = accent,
                unfocusedLabelColor = HudColors.TextSecondary,
                cursorColor = accent,
                focusedContainerColor = HudColors.CodeBg,
                unfocusedContainerColor = HudColors.CodeBg,
                disabledContainerColor = HudColors.PanelAlt,
                disabledBorderColor = HudColors.BorderDim,
                disabledTextColor = HudColors.TextMuted,
                disabledLabelColor = HudColors.TextMuted
            ),
            modifier = Modifier
                .fillMaxWidth()
                .onFocusChanged { focus -> if (focus.isFocused) onInteraction() }
                .testTag("question-custom-$index")
        )
    }
}

@Composable
private fun OptionChip(
    option: QuestionOption,
    selected: Boolean,
    enabled: Boolean,
    multiSelect: Boolean,
    accent: Color,
    tag: String,
    onClick: () -> Unit
) {
    val shape = RoundedCornerShape(2.dp)
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()
    val bg = when {
        pressed -> accent.copy(alpha = 0.32f)
        selected -> accent.copy(alpha = 0.22f)
        else -> HudColors.PanelAlt
    }
    val borderColor = when {
        selected -> accent
        enabled -> HudColors.BorderDim
        else -> HudColors.BorderDim.copy(alpha = 0.5f)
    }

    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .clip(shape)
            .background(bg)
            .border(if (selected) 2.dp else 1.dp, borderColor, shape)
            .then(
                if (multiSelect) {
                    Modifier.toggleable(
                        value = selected,
                        enabled = enabled,
                        role = Role.Checkbox,
                        interactionSource = interactionSource,
                        indication = null,
                        onValueChange = { onClick() }
                    )
                } else {
                    Modifier.selectable(
                        selected = selected,
                        enabled = enabled,
                        role = Role.RadioButton,
                        interactionSource = interactionSource,
                        indication = null,
                        onClick = onClick
                    )
                }
            )
            .semantics { this.selected = selected }
            .heightIn(min = 48.dp)
            .padding(horizontal = 12.dp, vertical = 8.dp)
            .testTag(tag)
    ) {
        Box(
            modifier = Modifier
                .size(11.dp)
                .background(if (selected) accent else Color.Transparent)
                .border(1.dp, if (selected) accent else HudColors.TextSecondary)
        )
        Spacer(modifier = Modifier.width(7.dp))
        Text(
            text = option.label,
            color = if (enabled) HudColors.TextPrimary else HudColors.TextMuted,
            fontSize = 13.sp,
            fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
            maxLines = 1,
            softWrap = false
        )
    }
}
