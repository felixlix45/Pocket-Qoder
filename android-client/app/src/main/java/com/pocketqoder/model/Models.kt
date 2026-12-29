package com.pocketqoder.model

enum class AgentState { IDLE, THINKING, TOOL_EXEC, APPROVAL_NEEDED, QUESTION_NEEDED, SUCCESS, ERROR }

data class Capabilities(val canInterrupt: Boolean = false, val mode: String = "HTTP_HOOKS")

data class ToolState(val name: String, val detail: String)

data class SessionState(
    val sessionId: String,
    val repoName: String = "",
    val state: AgentState = AgentState.IDLE,
    val taskSummary: String = "",
    val activeTool: ToolState? = null,
    val activeSubagents: Int = 0,
    val filesChanged: Int = 0,
    val activeTasks: Int = 0,
    val capabilities: Capabilities = Capabilities(),
)

data class QuestionOption(val label: String, val description: String, val preview: String? = null)

data class Question(
    val header: String,
    val question: String,
    val options: List<QuestionOption>,
    val multiSelect: Boolean = false,
)

data class ApprovalCard(
    val sessionId: String,
    val requestId: String,
    val title: String,
    val preview: String = "",
    val actionType: String = "TOOL",
    val riskLevel: String = "MEDIUM",
    val supportsSessionAllow: Boolean = false,
    val sessionAllowPreview: String? = null,
    val questions: List<Question> = emptyList(),
)

data class PairingConfig(val url: String, val token: String)

data class CompanionState(
    val connected: Boolean = false,
    val connectionStatus: String = "Not paired",
    val paired: PairingConfig? = null,
    val sessions: List<SessionState> = emptyList(),
    val pendingApprovals: List<ApprovalCard> = emptyList(),
    val submittedRequestIds: Set<String> = emptySet(),
    val batteryPercent: Int = -1,
    val batteryTemperatureC: Float = 0f,
    val lastActivityAt: Long = 0,
    val dimmed: Boolean = false,
    val error: String? = null,
)
