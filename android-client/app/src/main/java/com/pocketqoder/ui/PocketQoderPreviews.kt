package com.pocketqoder.ui

import androidx.compose.runtime.Composable
import androidx.compose.ui.tooling.preview.Preview
import com.pocketqoder.model.AgentState
import com.pocketqoder.model.ApprovalCard
import com.pocketqoder.model.Capabilities
import com.pocketqoder.model.CompanionState
import com.pocketqoder.model.PairingConfig
import com.pocketqoder.model.Question
import com.pocketqoder.model.QuestionOption
import com.pocketqoder.model.SessionState
import com.pocketqoder.model.ToolState

private fun previewSession(
    state: AgentState = AgentState.IDLE,
    sessionId: String = "sess-1",
    repoName: String = "pocket-qoder",
    subagents: Int = 0
): SessionState = SessionState(
    sessionId = sessionId,
    repoName = repoName,
    state = state,
    taskSummary = "Refactor permission bridge and verify approval round-trip latency on device",
    activeTool = if (state == AgentState.TOOL_EXEC) ToolState("Bash", "./gradlew assembleDebug") else null,
    activeSubagents = subagents,
    filesChanged = 6,
    activeTasks = 3,
    capabilities = Capabilities(canInterrupt = true, mode = "SDK")
)

private fun previewState(
    agentState: AgentState = AgentState.IDLE,
    subagents: Int = 3,
    pending: List<ApprovalCard> = emptyList(),
    connected: Boolean = true
): CompanionState = CompanionState(
    connected = connected,
    connectionStatus = if (connected) "Connected to bridge" else "Not paired",
    paired = if (connected) PairingConfig("ws://192.168.1.50:8787", "token-preview") else null,
    sessions = listOf(
        previewSession(state = agentState, subagents = subagents),
        previewSession(state = AgentState.THINKING, sessionId = "sess-2", repoName = "myfam", subagents = 1)
    ),
    pendingApprovals = pending,
    batteryPercent = 78,
    batteryTemperatureC = if (agentState == AgentState.TOOL_EXEC) 42.5f else 33.8f
)

@Composable
private fun PreviewHarness(state: CompanionState) {
    PocketQoderApp(
        state = state,
        onPair = {},
        onUnpair = {},
        onDecision = { _, _, _, _ -> },
        onAnswers = { _, _ -> },
        onInterrupt = {},
        onInteraction = {},
        onModalVisibility = {}
    )
}

@Preview(name = "Aspect 16x9", widthDp = 640, heightDp = 360, showBackground = true, backgroundColor = 0xFF000000)
@Composable
private fun PreviewAspect16x9() {
    PreviewHarness(previewState(AgentState.TOOL_EXEC, subagents = 4))
}

@Preview(name = "Aspect 19x9", widthDp = 760, heightDp = 360, showBackground = true, backgroundColor = 0xFF000000)
@Composable
private fun PreviewAspect19x9() {
    PreviewHarness(previewState(AgentState.THINKING, subagents = 2))
}

@Preview(name = "Aspect 20x9", widthDp = 800, heightDp = 360, showBackground = true, backgroundColor = 0xFF000000)
@Composable
private fun PreviewAspect20x9() {
    PreviewHarness(previewState(AgentState.IDLE, subagents = 0))
}

@Preview(name = "State IDLE", widthDp = 640, heightDp = 360, showBackground = true, backgroundColor = 0xFF000000)
@Composable
private fun PreviewStateIdle() {
    PreviewHarness(previewState(AgentState.IDLE))
}

@Preview(name = "State THINKING", widthDp = 640, heightDp = 360, showBackground = true, backgroundColor = 0xFF000000)
@Composable
private fun PreviewStateThinking() {
    PreviewHarness(previewState(AgentState.THINKING))
}

@Preview(name = "State TOOL_EXEC", widthDp = 640, heightDp = 360, showBackground = true, backgroundColor = 0xFF000000)
@Composable
private fun PreviewStateToolExec() {
    PreviewHarness(previewState(AgentState.TOOL_EXEC))
}

@Preview(name = "State APPROVAL_NEEDED", widthDp = 640, heightDp = 360, showBackground = true, backgroundColor = 0xFF000000)
@Composable
private fun PreviewStateApprovalNeeded() {
    PreviewHarness(previewState(AgentState.APPROVAL_NEEDED))
}

@Preview(name = "State QUESTION_NEEDED", widthDp = 640, heightDp = 360, showBackground = true, backgroundColor = 0xFF000000)
@Composable
private fun PreviewStateQuestionNeeded() {
    PreviewHarness(previewState(AgentState.QUESTION_NEEDED))
}

@Preview(name = "State SUCCESS", widthDp = 640, heightDp = 360, showBackground = true, backgroundColor = 0xFF000000)
@Composable
private fun PreviewStateSuccess() {
    PreviewHarness(previewState(AgentState.SUCCESS))
}

@Preview(name = "State ERROR", widthDp = 640, heightDp = 360, showBackground = true, backgroundColor = 0xFF000000)
@Composable
private fun PreviewStateError() {
    PreviewHarness(previewState(AgentState.ERROR, connected = false))
}

@Preview(name = "Approval 16x9", widthDp = 640, heightDp = 360, showBackground = true, backgroundColor = 0xFF000000)
@Composable
private fun PreviewApprovalOverlay() {
    val card = ApprovalCard(
        sessionId = "sess-1",
        requestId = "req-1",
        title = "Run database migration script",
        preview = "$ ./scripts/migrate.sh --env staging\nApplying 4 pending migrations...\n" +
            "DROP TABLE legacy_sessions;\nALTER TABLE users ADD COLUMN family_id TEXT;",
        actionType = "BASH",
        riskLevel = "HIGH",
        supportsSessionAllow = true,
        sessionAllowPreview = "Bash(./scripts/migrate.sh:*)"
    )
    val second = card.copy(requestId = "req-2", title = "Write build artifacts")
    PreviewHarness(
        previewState(AgentState.APPROVAL_NEEDED, pending = listOf(card, second)).copy(
            sessions = listOf(previewSession(AgentState.APPROVAL_NEEDED))
        )
    )
}

@Preview(name = "Question 19x9", widthDp = 760, heightDp = 360, showBackground = true, backgroundColor = 0xFF000000)
@Composable
private fun PreviewQuestionOverlay() {
    val card = ApprovalCard(
        sessionId = "sess-1",
        requestId = "req-q",
        title = "Clarify implementation target",
        questions = listOf(
            Question(
                header = "Target",
                question = "Which module should receive the fix?",
                options = listOf(
                    QuestionOption("Bridge", "Node.js WebSocket bridge"),
                    QuestionOption("Android UI", "Compose client", preview = "ui/ApprovalOverlay.kt")
                )
            ),
            Question(
                header = "Checks",
                question = "Run which verification suites?",
                options = listOf(
                    QuestionOption("Unit tests", "JVM unit tests"),
                    QuestionOption("Lint", "Android lint"),
                    QuestionOption("Bridge tests", "Bridge test suite")
                ),
                multiSelect = true
            )
        )
    )
    PreviewHarness(previewState(AgentState.QUESTION_NEEDED, pending = listOf(card)))
}

@Preview(name = "Tiny landscape 480x270", widthDp = 480, heightDp = 270, showBackground = true, backgroundColor = 0xFF000000)
@Composable
private fun PreviewTinyLandscape() {
    val card = ApprovalCard(
        sessionId = "sess-2",
        requestId = "req-tiny",
        title = "Edit settings.gradle.kts",
        preview = "diff --git a/settings.gradle.kts b/settings.gradle.kts\n+include(\":feature:family\")",
        riskLevel = "MEDIUM",
        supportsSessionAllow = false
    )
    PreviewHarness(previewState(AgentState.APPROVAL_NEEDED, pending = listOf(card)))
}

@Preview(name = "Tablet 1280x800", widthDp = 1280, heightDp = 800, showBackground = true, backgroundColor = 0xFF000000)
@Composable
private fun PreviewTablet() {
    PreviewHarness(previewState(AgentState.SUCCESS, subagents = 6))
}
