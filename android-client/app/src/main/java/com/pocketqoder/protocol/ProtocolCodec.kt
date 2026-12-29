package com.pocketqoder.protocol

import com.pocketqoder.model.AgentState
import com.pocketqoder.model.ApprovalCard
import com.pocketqoder.model.Capabilities
import com.pocketqoder.model.Question
import com.pocketqoder.model.QuestionOption
import com.pocketqoder.model.SessionState
import com.pocketqoder.model.ToolState
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener

object ProtocolCodec {
    private val VALID_MODES = setOf("HTTP_HOOKS", "AGENT_SDK", "MOCK")
    private val VALID_RISK = setOf("LOW", "MEDIUM", "HIGH")
    private val AGENT_STATE_NAMES = AgentState.entries.mapTo(HashSet()) { it.name }

    private val SESSION_ITEM_KEYS = setOf(
        "sessionId", "repoName", "state", "taskSummary", "activeTool",
        "activeSubagents", "filesChanged", "activeTasks", "capabilities",
    )
    private val AGENT_STATE_KEYS = SESSION_ITEM_KEYS + setOf("type", "timestamp")
    private val SNAPSHOT_KEYS = setOf("type", "sessionId", "timestamp", "sessions", "pendingApprovals")
    private val APPROVAL_REQUIRED_KEYS = setOf(
        "type", "sessionId", "requestId", "timestamp", "actionType", "title",
        "preview", "riskLevel", "supportsSessionAllow", "sessionAllowPreview",
    )
    private val QUESTION_REQUIRED_KEYS = setOf(
        "type", "sessionId", "requestId", "timestamp", "title", "questions",
    )
    private val QUESTION_KEYS = setOf("header", "question", "options", "multiSelect")
    private val OPTION_KEYS = setOf("label", "description", "preview")
    private val ACTIVE_TOOL_KEYS = setOf("name", "detail")
    private val CAPABILITIES_KEYS = setOf("canInterrupt", "mode")
    private val APPROVAL_DISMISSED_KEYS = setOf("type", "sessionId", "requestId", "reason", "timestamp")
    private val SESSION_RESULT_KEYS = setOf(
        "type", "sessionId", "timestamp", "status", "summary", "filesChanged", "durationMs",
    )
    private val HEARTBEAT_KEYS = setOf("type", "sessionId", "timestamp")

    fun parseDownstream(text: String): DownstreamEvent? {
        if (text.isBlank() || text.length > MAX_PACKET_CHARS) return null
        val obj = try {
            val tokener = JSONTokener(text)
            val parsed = JSONObject(tokener)
            if (tokener.nextClean() != 0.toChar()) return null
            parsed
        } catch (_: Exception) {
            return null
        }

        val type = obj.opt("type") as? String ?: return null
        if (type.isEmpty() || type.length > 64) return null
        val sessionId = obj.opt("sessionId") as? String ?: return null
        if (sessionId.isBlank() || sessionId.length > 512) return null
        obj.opt("timestamp")?.let { asNonNegativeLong(it) ?: return null }
            ?: return null

        return try {
            when (type) {
                "session_snapshot" -> parseSnapshot(obj, sessionId)
                "agent_state" -> {
                    if (!hasOnlyKeys(obj, AGENT_STATE_KEYS)) return null
                    parseSessionFields(obj, AGENT_STATE_KEYS)?.let { DownstreamEvent.AgentStateUpdate(it) }
                }
                "approval_required" -> parseApprovalRequired(obj, sessionId)?.let { DownstreamEvent.ApprovalUpsert(it) }
                "question_required" -> parseQuestionRequired(obj, sessionId)?.let { DownstreamEvent.ApprovalUpsert(it) }
                "approval_dismissed" -> {
                    if (!hasOnlyKeys(obj, APPROVAL_DISMISSED_KEYS)) return null
                    val requestId = readRequiredString(obj, "requestId", MAX_ID_LENGTH, allowEmpty = false) ?: return null
                    val reason = readRequiredString(obj, "reason", MAX_PACKET_CHARS, allowEmpty = true) ?: return null
                    DownstreamEvent.ApprovalDismissed(sessionId, requestId, reason)
                }
                "session_result" -> {
                    if (!hasOnlyKeys(obj, SESSION_RESULT_KEYS)) return null
                    val statusStr = obj.opt("status") as? String
                    if (statusStr != "SUCCESS" && statusStr != "ERROR") return null
                    val summary = readRequiredString(obj, "summary", MAX_PACKET_CHARS, allowEmpty = true) ?: return null
                    val filesChanged = readRequiredNonNegativeInt(obj, "filesChanged") ?: return null
                    if (!obj.has("durationMs")) return null
                    val durationNumber = obj.opt("durationMs") as? Number ?: return null
                    val durationDouble = durationNumber.toDouble()
                    if (durationDouble.isNaN() || durationDouble.isInfinite() ||
                        durationDouble < 0.0 || durationDouble > MAX_SAFE_INTEGER_DOUBLE
                    ) {
                        return null
                    }
                    DownstreamEvent.SessionResult(
                        sessionId = sessionId,
                        status = if (statusStr == "SUCCESS") AgentState.SUCCESS else AgentState.ERROR,
                        summary = summary,
                        filesChanged = filesChanged,
                        durationMs = durationDouble.toLong(),
                    )
                }
                "heartbeat" -> {
                    if (!hasOnlyKeys(obj, HEARTBEAT_KEYS) || sessionId != "*") return null
                    DownstreamEvent.ServerHeartbeat
                }
                else -> null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun parseSnapshot(obj: JSONObject, envelopeSessionId: String): DownstreamEvent.Snapshot? {
        if (envelopeSessionId != "*") return null
        if (!hasOnlyKeys(obj, SNAPSHOT_KEYS)) return null
        val sessionsArray = obj.opt("sessions") as? JSONArray ?: return null
        val pendingArray = obj.opt("pendingApprovals") as? JSONArray ?: return null
        if (sessionsArray.length() > MAX_LIST_ITEMS || pendingArray.length() > MAX_LIST_ITEMS) return null

        val sessions = ArrayList<SessionState>(sessionsArray.length())
        for (i in 0 until sessionsArray.length()) {
            val item = sessionsArray.opt(i) as? JSONObject ?: return null
            val session = parseSessionFields(item, SESSION_ITEM_KEYS) ?: return null
            sessions.add(session)
        }

        val pending = ArrayList<ApprovalCard>(pendingArray.length())
        for (i in 0 until pendingArray.length()) {
            val item = pendingArray.opt(i) as? JSONObject ?: return null
            val itemType = item.opt("type") as? String ?: return null
            val itemSessionId = item.opt("sessionId") as? String ?: return null
            if (itemSessionId.isBlank() || itemSessionId.length > 512) return null
            if (item.opt("timestamp")?.let { asNonNegativeLong(it) } == null) return null
            val card = when (itemType) {
                "approval_required" -> parseApprovalRequired(item, itemSessionId)
                "question_required" -> parseQuestionRequired(item, itemSessionId)
                else -> null
            } ?: return null
            pending.add(card)
        }

        return DownstreamEvent.Snapshot(sessions, pending)
    }

    private fun parseSessionFields(obj: JSONObject, allowedKeys: Set<String>): SessionState? {
        if (!hasOnlyKeys(obj, allowedKeys)) return null
        val sessionId = obj.opt("sessionId") as? String ?: return null
        if (sessionId.isBlank() || sessionId.length > 512) return null
        val stateName = obj.opt("state") as? String ?: return null
        if (stateName !in AGENT_STATE_NAMES) return null
        val state = AgentState.valueOf(stateName)

        val repoName = readRequiredString(obj, "repoName", MAX_PACKET_CHARS, allowEmpty = true) ?: return null
        val taskSummary = readRequiredString(obj, "taskSummary", MAX_PACKET_CHARS, allowEmpty = true) ?: return null

        val activeTool = if (!obj.has("activeTool")) {
            null
        } else {
            val raw = obj.opt("activeTool") as? JSONObject ?: return null
            if (!hasOnlyKeys(raw, ACTIVE_TOOL_KEYS)) return null
            val name = readRequiredString(raw, "name", MAX_PACKET_CHARS, allowEmpty = false) ?: return null
            val detail = if (!raw.has("detail")) {
                ""
            } else {
                readRequiredString(raw, "detail", MAX_PACKET_CHARS, allowEmpty = true) ?: return null
            }
            ToolState(name = name, detail = detail)
        }

        val activeSubagents = readRequiredNonNegativeInt(obj, "activeSubagents") ?: return null
        val filesChanged = readRequiredNonNegativeInt(obj, "filesChanged") ?: return null
        val activeTasks = if (!obj.has("activeTasks")) {
            0
        } else {
            readRequiredNonNegativeInt(obj, "activeTasks") ?: return null
        }

        val capabilitiesObj = obj.opt("capabilities") as? JSONObject ?: return null
        if (!hasOnlyKeys(capabilitiesObj, CAPABILITIES_KEYS)) return null
        val canInterrupt = capabilitiesObj.opt("canInterrupt") as? Boolean ?: return null
        val mode = capabilitiesObj.opt("mode") as? String ?: return null
        if (mode !in VALID_MODES) return null
        val capabilities = Capabilities(canInterrupt = canInterrupt, mode = mode)

        return SessionState(
            sessionId = sessionId,
            repoName = repoName,
            state = state,
            taskSummary = taskSummary,
            activeTool = activeTool,
            activeSubagents = activeSubagents,
            filesChanged = filesChanged,
            activeTasks = activeTasks,
            capabilities = capabilities,
        )
    }

    private fun parseApprovalRequired(obj: JSONObject, sessionId: String): ApprovalCard? {
        if (!hasOnlyKeys(obj, APPROVAL_REQUIRED_KEYS)) return null
        val requestId = readRequiredString(obj, "requestId", MAX_ID_LENGTH, allowEmpty = false) ?: return null
        val title = readRequiredString(obj, "title", MAX_PACKET_CHARS, allowEmpty = false) ?: return null
        val actionType = readRequiredString(obj, "actionType", MAX_PACKET_CHARS, allowEmpty = false) ?: return null
        val preview = readRequiredString(obj, "preview", MAX_PACKET_CHARS, allowEmpty = true) ?: return null
        val riskLevel = obj.opt("riskLevel") as? String ?: return null
        if (riskLevel !in VALID_RISK) return null
        val supportsSessionAllow = obj.opt("supportsSessionAllow") as? Boolean ?: return null
        val sessionAllowPreview: String? = if (!obj.has("sessionAllowPreview")) {
            null
        } else {
            readRequiredString(obj, "sessionAllowPreview", MAX_PACKET_CHARS, allowEmpty = true) ?: return null
        }

        return ApprovalCard(
            sessionId = sessionId,
            requestId = requestId,
            title = title,
            preview = preview,
            actionType = actionType,
            riskLevel = riskLevel,
            supportsSessionAllow = supportsSessionAllow,
            sessionAllowPreview = sessionAllowPreview,
            questions = emptyList(),
        )
    }

    private fun parseQuestionRequired(obj: JSONObject, sessionId: String): ApprovalCard? {
        if (!hasOnlyKeys(obj, QUESTION_REQUIRED_KEYS)) return null
        val requestId = readRequiredString(obj, "requestId", MAX_ID_LENGTH, allowEmpty = false) ?: return null
        val title = readRequiredString(obj, "title", MAX_PACKET_CHARS, allowEmpty = false) ?: return null
        val questionsArray = obj.opt("questions") as? JSONArray ?: return null
        if (questionsArray.length() == 0 || questionsArray.length() > MAX_LIST_ITEMS) return null

        val questions = ArrayList<Question>(questionsArray.length())
        for (i in 0 until questionsArray.length()) {
            val qObj = questionsArray.opt(i) as? JSONObject ?: return null
            if (!hasOnlyKeys(qObj, QUESTION_KEYS)) return null
            val header = readRequiredString(qObj, "header", 200, allowEmpty = true) ?: return null
            val question = readRequiredString(qObj, "question", 4000, allowEmpty = false) ?: return null
            val multiSelect = if (!qObj.has("multiSelect")) {
                false
            } else {
                qObj.opt("multiSelect") as? Boolean ?: return null
            }
            val optionsArray = qObj.opt("options") as? JSONArray ?: return null
            if (optionsArray.length() > 64) return null
            val options = ArrayList<QuestionOption>(optionsArray.length())
            for (j in 0 until optionsArray.length()) {
                val oObj = optionsArray.opt(j) as? JSONObject ?: return null
                if (!hasOnlyKeys(oObj, OPTION_KEYS)) return null
                val label = readRequiredString(oObj, "label", 1000, allowEmpty = false) ?: return null
                val description = readRequiredString(oObj, "description", 4000, allowEmpty = true) ?: return null
                val preview: String? = if (!oObj.has("preview")) {
                    null
                } else {
                    readRequiredString(oObj, "preview", 20_000, allowEmpty = true) ?: return null
                }
                options.add(QuestionOption(label = label, description = description, preview = preview))
            }
            questions.add(
                Question(
                    header = header,
                    question = question,
                    options = options,
                    multiSelect = multiSelect,
                ),
            )
        }

        return ApprovalCard(
            sessionId = sessionId,
            requestId = requestId,
            title = title,
            preview = "",
            actionType = "QUESTION",
            riskLevel = "MEDIUM",
            supportsSessionAllow = false,
            sessionAllowPreview = null,
            questions = questions,
        )
    }

    private fun hasOnlyKeys(obj: JSONObject, allowed: Set<String>): Boolean {
        val keys = obj.keys()
        while (keys.hasNext()) {
            if (keys.next() !in allowed) return false
        }
        return true
    }

    private fun readRequiredString(
        obj: JSONObject,
        key: String,
        maxLength: Int,
        allowEmpty: Boolean,
    ): String? {
        if (!obj.has(key)) return null
        val raw = obj.opt(key) as? String ?: return null
        if (raw.length > maxLength) return null
        if (!allowEmpty && raw.isEmpty()) return null
        return raw
    }

    private fun readRequiredNonNegativeInt(obj: JSONObject, key: String): Int? {
        if (!obj.has(key)) return null
        val value = asNonNegativeLong(obj.opt(key)) ?: return null
        return if (value <= Int.MAX_VALUE.toLong()) value.toInt() else null
    }

    private fun asNonNegativeLong(raw: Any?): Long? {
        if (raw !is Number) return null
        val d = raw.toDouble()
        if (d.isNaN() || d.isInfinite() || d < 0.0 || d != Math.floor(d) || d > MAX_SAFE_INTEGER_DOUBLE) return null
        return d.toLong()
    }

    fun validateAnswers(card: ApprovalCard, answers: Map<String, String>): Boolean {
        if (card.questions.isEmpty()) return false
        val expectedKeys = card.questions.mapTo(HashSet()) { it.question }
        if (expectedKeys.isEmpty() || expectedKeys.size > 32) return false
        if (answers.size != expectedKeys.size || answers.keys != expectedKeys) return false
        return answers.all { (k, v) ->
            k.isNotEmpty() && k.length <= 4000 && v.isNotBlank() && v.length <= 8000
        }
    }

    fun buildApprovalDecision(
        sessionId: String,
        requestId: String,
        approve: Boolean,
        allowForSession: Boolean,
        interrupt: Boolean,
        timestamp: Long,
    ): String {
        val json = JSONObject()
            .put("type", "approval_decision")
            .put("sessionId", sessionId)
            .put("timestamp", timestamp)
            .put("requestId", requestId)
            .put("decision", if (approve) "APPROVE" else "DENY")
            .put("allowForSession", approve && allowForSession)
        if (!approve && interrupt) {
            json.put("interrupt", true)
        }
        return json.toString()
    }

    fun buildQuestionAnswer(
        sessionId: String,
        requestId: String,
        answers: Map<String, String>,
        timestamp: Long,
    ): String {
        val answersJson = JSONObject()
        for ((key, value) in answers) {
            answersJson.put(key, value)
        }
        return JSONObject()
            .put("type", "question_answer")
            .put("sessionId", sessionId)
            .put("timestamp", timestamp)
            .put("requestId", requestId)
            .put("answers", answersJson)
            .toString()
    }

    fun buildInterruptSession(sessionId: String, timestamp: Long): String =
        JSONObject()
            .put("type", "interrupt_session")
            .put("sessionId", sessionId)
            .put("timestamp", timestamp)
            .toString()

    fun buildHeartbeat(timestamp: Long): String =
        JSONObject()
            .put("type", "heartbeat")
            .put("sessionId", "*")
            .put("timestamp", timestamp)
            .toString()

    private const val MAX_PACKET_CHARS = 2_000_000
    private const val MAX_LIST_ITEMS = 2000
    private const val MAX_ID_LENGTH = 512
    private const val MAX_SAFE_INTEGER_DOUBLE = 9_007_199_254_740_991.0
}
