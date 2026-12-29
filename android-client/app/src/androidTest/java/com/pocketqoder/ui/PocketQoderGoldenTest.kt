package com.pocketqoder.ui

import android.Manifest
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.ComposeContentTestRule
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.pocketqoder.model.AgentState
import com.pocketqoder.model.ApprovalCard
import com.pocketqoder.model.Capabilities
import com.pocketqoder.model.CompanionState
import com.pocketqoder.model.PairingConfig
import com.pocketqoder.model.Question
import com.pocketqoder.model.QuestionOption
import com.pocketqoder.model.SessionState
import com.pocketqoder.model.ToolState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PocketQoderGoldenTest {

    @get:Rule
    val composeRule = createComposeRule()

    private class RecordedCallbacks {
        val pairs = mutableListOf<PairingConfig>()
        val unpairs = mutableListOf<Boolean>()
        val decisions = mutableListOf<List<Any>>()
        val answers = mutableListOf<Pair<String, Map<String, String>>>()
        val interrupts = mutableListOf<String>()
        val interactions = mutableListOf<Boolean>()
        val modalVisibility = mutableListOf<Boolean>()
    }

    private fun toolCard(
        requestId: String = "req-1",
        sessionId: String = "sess-1",
        title: String = "Run shell command",
        supportsSessionAllow: Boolean = false,
        sessionAllowPreview: String? = null
    ): ApprovalCard = ApprovalCard(
        sessionId = sessionId,
        requestId = requestId,
        title = title,
        preview = "git status\nOn branch main\nChanges not staged for commit:\n  modified: bridge/src/server.ts",
        actionType = "BASH",
        riskLevel = "MEDIUM",
        supportsSessionAllow = supportsSessionAllow,
        sessionAllowPreview = sessionAllowPreview
    )

    private fun ComposeContentTestRule.renderApp(
        state: CompanionState,
        callbacks: RecordedCallbacks,
        modifier: Modifier = Modifier
    ) {
        setContent {
            PocketQoderApp(
                state = state,
                onPair = { callbacks.pairs.add(it) },
                onUnpair = { callbacks.unpairs.add(true) },
                onDecision = { id, approve, allowSession, interrupt ->
                    callbacks.decisions.add(listOf(id, approve, allowSession, interrupt))
                },
                onAnswers = { id, map -> callbacks.answers.add(id to map) },
                onInterrupt = { callbacks.interrupts.add(it) },
                onInteraction = { callbacks.interactions.add(true) },
                onModalVisibility = { callbacks.modalVisibility.add(it) },
                modifier = modifier
            )
        }
    }

    private fun assertInBounds(
        tag: String,
        maxWidthPx: Float,
        maxHeightPx: Float,
        minHeightPx: Float = 0f
    ) {
        val node = composeRule.onNodeWithTag(tag)
        node.assertIsDisplayed()
        val bounds = node.fetchSemanticsNode().boundsInRoot
        assertTrue("Expected $tag left >= 0, was $bounds", bounds.left >= -1f)
        assertTrue("Expected $tag top >= 0, was $bounds", bounds.top >= -1f)
        assertTrue("Expected $tag right <= $maxWidthPx, was $bounds", bounds.right <= maxWidthPx + 1f)
        assertTrue("Expected $tag bottom <= $maxHeightPx, was $bounds", bounds.bottom <= maxHeightPx + 1f)
        assertTrue("Expected $tag height >= $minHeightPx, was $bounds", bounds.height >= minHeightPx - 0.5f)
    }

    private fun grantCameraPermissionBestEffort() {
        // Never revoke afterwards: revoking a runtime permission force-stops the target app process.
        runCatching {
            val instrumentation = InstrumentationRegistry.getInstrumentation()
            instrumentation.uiAutomation.grantRuntimePermission(
                instrumentation.targetContext.packageName,
                Manifest.permission.CAMERA
            )
        }
    }

    @Test
    fun pairingManualValidationMaskingAndFallbacks() {
        grantCameraPermissionBestEffort()
        val callbacks = RecordedCallbacks()
        composeRule.renderApp(
            CompanionState(connected = false, connectionStatus = "Not paired"),
            callbacks
        )

        composeRule.onNodeWithTag("manual-url-input").assertDoesNotExist()

        composeRule.onNodeWithTag("pair-button").assertIsDisplayed().performClick()
        composeRule.waitForIdle()

        composeRule.onNodeWithTag("manual-url-input").assertIsDisplayed()
        composeRule.onNodeWithTag("manual-token-input").assertIsDisplayed()
        composeRule.onNodeWithTag("manual-ws-warning").assertIsDisplayed()
        assertEquals("Manual modal must flag modal visibility true once", listOf(true), callbacks.modalVisibility)
        assertTrue(callbacks.interactions.isNotEmpty())

        // Masked by default with Show/Hide toggle.
        composeRule.onNodeWithText("Show").assertExists().performClick()
        composeRule.onNodeWithText("Hide").assertExists().performClick()
        composeRule.onNodeWithText("Show").assertExists()

        // Invalid URL + blank token -> friendly inline error, never calls onPair.
        composeRule.onNodeWithTag("manual-url-input").performTextInput("not-a-url")
        composeRule.onNodeWithTag("manual-token-input").performTextInput("")
        composeRule.onNodeWithTag("manual-connect-button").performClick()
        composeRule.waitForIdle()

        composeRule.onNodeWithTag("manual-error-text").assertExists()
        assertTrue("Invalid pairing must not invoke onPair", callbacks.pairs.isEmpty())

        // Manual -> Scanner fallback; onModalVisibility stays true continuously across modal switch.
        composeRule.onNodeWithTag("manual-to-scanner-button").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("scanner-manual-button").assertExists()
        assertEquals(listOf(true), callbacks.modalVisibility)

        // Scanner -> Manual fallback via pinned Manual entry button.
        composeRule.onNodeWithTag("scanner-manual-button").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("manual-url-input").assertIsDisplayed()
        assertEquals(listOf(true), callbacks.modalVisibility)

        // Valid ws URL pairs with exact URL and token and dismisses modal with onModalVisibility(false).
        composeRule.onNodeWithTag("manual-url-input").performTextInput("ws://192.168.1.50:8787")
        composeRule.onNodeWithTag("manual-token-input").performTextInput("tok-secret-123")
        composeRule.onNodeWithTag("manual-connect-button").performClick()
        composeRule.waitForIdle()

        assertEquals(1, callbacks.pairs.size)
        assertEquals("ws://192.168.1.50:8787", callbacks.pairs.single().url)
        assertEquals("tok-secret-123", callbacks.pairs.single().token)
        composeRule.onNodeWithTag("manual-url-input").assertDoesNotExist()
        assertEquals(listOf(true, false), callbacks.modalVisibility)
    }

    @Test
    fun scannerOpensFromTopBarAndFlagsModalVisibility() {
        grantCameraPermissionBestEffort()

        val callbacks = RecordedCallbacks()
        composeRule.renderApp(
            CompanionState(connected = false, connectionStatus = "Not paired"),
            callbacks
        )

        composeRule.onNodeWithTag("scan-qr-button").assertIsDisplayed().performClick()
        composeRule.waitForIdle()

        composeRule.onNodeWithTag("scanner-manual-button").assertExists()
        composeRule.onNodeWithTag("scanner-close-button").assertExists()
        assertEquals(listOf(true), callbacks.modalVisibility)

        composeRule.onNodeWithTag("scanner-close-button").performClick()
        composeRule.waitForIdle()

        composeRule.onNodeWithTag("scanner-manual-button").assertDoesNotExist()
        assertEquals(listOf(true, false), callbacks.modalVisibility)
        assertTrue("No QR was confirmed, so onPair must not fire", callbacks.pairs.isEmpty())
    }

    @Test
    fun disconnectedPendingCardAllowsNoDecision() {
        val callbacks = RecordedCallbacks()
        composeRule.renderApp(
            CompanionState(
                connected = false,
                connectionStatus = "Offline",
                sessions = listOf(
                    SessionState(sessionId = "sess-1", repoName = "pocket-qoder", state = AgentState.APPROVAL_NEEDED)
                ),
                pendingApprovals = listOf(toolCard(requestId = "req-offline"))
            ),
            callbacks
        )

        composeRule.onNodeWithTag("approve-button").assertExists().assertIsNotEnabled()
        composeRule.onNodeWithTag("deny-button").assertExists().assertIsNotEnabled()
        composeRule.onNodeWithTag("decision-lock-status").assertExists()
        composeRule.onNodeWithTag("vol-up-hint").assertDoesNotExist()
        composeRule.onNodeWithTag("vol-down-hint").assertDoesNotExist()
        composeRule.onNodeWithTag("deny-stop-button").assertDoesNotExist()
        assertTrue(callbacks.decisions.isEmpty())
    }

    @Test
    fun twoApprovalsHeadBadgeOwningRepoLabelAndSessionSwitching() {
        val callbacks = RecordedCallbacks()
        composeRule.renderApp(
            CompanionState(
                connected = true,
                connectionStatus = "Connected",
                sessions = listOf(
                    SessionState(sessionId = "s1", repoName = "alpha-repo", state = AgentState.THINKING),
                    SessionState(sessionId = "s2", repoName = "beta-repo", state = AgentState.APPROVAL_NEEDED)
                ),
                pendingApprovals = listOf(
                    toolCard(requestId = "req-head", sessionId = "s2", title = "Head command"),
                    toolCard(requestId = "req-tail", sessionId = "s1", title = "Tail command")
                )
            ),
            callbacks
        )

        composeRule.onNodeWithTag("approval-head-badge").assertIsDisplayed()
        composeRule.onNodeWithTag("more-pending-text").assertIsDisplayed().assertTextEquals("+1 more pending")
        composeRule.onNodeWithTag("approval-owner-repo").assertTextEquals("beta-repo")
        composeRule.onNodeWithText("Head command").assertExists()

        // Ambient switcher can focus another session while pending head card stays pinned to its own owner.
        composeRule.onNodeWithTag("session-chip-s2").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("ambient-repo-name").assertTextEquals("beta-repo")
        composeRule.onNodeWithTag("approval-owner-repo").assertTextEquals("beta-repo")
        composeRule.onNodeWithText("Head command").assertExists()

        composeRule.onNodeWithTag("session-chip-s1").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("ambient-repo-name").assertTextEquals("alpha-repo")
        composeRule.onNodeWithTag("approval-owner-repo").assertTextEquals("beta-repo")
        composeRule.onNodeWithText("Head command").assertExists()
    }

    @Test
    fun approveMapsCorrectIdDisablesUntilActualDismissalAndResetsSessionAllow() {
        val callbacks = RecordedCallbacks()
        val scopePreview = "Bash(./gradlew:*)"
        val cardOne = toolCard(
            requestId = "req-1",
            title = "First request",
            supportsSessionAllow = true,
            sessionAllowPreview = scopePreview
        )
        val cardTwo = toolCard(
            requestId = "req-2",
            title = "Second request",
            supportsSessionAllow = true,
            sessionAllowPreview = scopePreview
        )
        var current by mutableStateOf(
            CompanionState(
                connected = true,
                connectionStatus = "Connected",
                sessions = listOf(SessionState(sessionId = "sess-1", repoName = "pocket-qoder")),
                pendingApprovals = listOf(cardOne, cardTwo)
            )
        )
        composeRule.setContent {
            PocketQoderApp(
                state = current,
                onPair = { callbacks.pairs.add(it) },
                onUnpair = {},
                onDecision = { id, approve, allowSession, interrupt ->
                    callbacks.decisions.add(listOf(id, approve, allowSession, interrupt))
                },
                onAnswers = { id, map -> callbacks.answers.add(id to map) },
                onInterrupt = { callbacks.interrupts.add(it) },
                onInteraction = { callbacks.interactions.add(true) },
                onModalVisibility = { callbacks.modalVisibility.add(it) }
            )
        }

        // Default session allow must be unchecked.
        composeRule.onNodeWithTag("session-allow-row").performScrollTo().assertIsOff()
        composeRule.onNodeWithTag("session-allow-scope").assertExists()

        // Approve without session allow -> tuple (requestId, true, false, false).
        composeRule.onNodeWithTag("approve-button").assertIsEnabled().performClick()
        composeRule.waitForIdle()

        assertEquals(listOf(listOf<Any>("req-1", true, false, false)), callbacks.decisions)
        // Bridge has NOT dismissed yet: card stays visible, controls disabled, no duplicate decisions.
        composeRule.onNodeWithText("First request").assertExists()
        composeRule.onNodeWithTag("approve-button").assertIsNotEnabled()
        composeRule.onNodeWithTag("deny-button").assertIsNotEnabled()
        composeRule.onNodeWithTag("decision-lock-status").assertExists()
        assertEquals(1, callbacks.decisions.size)

        // Host dismisses head from actual bridge update -> next card appears enabled, allow state reset.
        composeRule.runOnIdle {
            current = current.copy(pendingApprovals = listOf(cardTwo))
        }
        composeRule.waitForIdle()

        composeRule.onNodeWithText("Second request").assertExists()
        composeRule.onNodeWithTag("approve-button").assertIsEnabled()
        composeRule.onNodeWithTag("session-allow-row").performScrollTo().assertIsOff()
        composeRule.onNodeWithTag("session-allow-row").performClick()
        composeRule.onNodeWithTag("session-allow-row").assertIsOn()
        composeRule.onNodeWithTag("approve-button").performClick()
        composeRule.waitForIdle()

        assertEquals(
            listOf(listOf<Any>("req-1", true, false, false), listOf<Any>("req-2", true, true, false)),
            callbacks.decisions
        )
    }

    @Test
    fun denialMapsCorrectIdWithoutInterrupt() {
        val callbacks = RecordedCallbacks()
        composeRule.renderApp(
            CompanionState(
                connected = true,
                connectionStatus = "Connected",
                sessions = listOf(SessionState(sessionId = "sess-1", repoName = "pocket-qoder")),
                pendingApprovals = listOf(toolCard(requestId = "req-deny"))
            ),
            callbacks
        )

        composeRule.onNodeWithTag("deny-button").assertIsEnabled().performClick()
        composeRule.waitForIdle()

        assertEquals(listOf(listOf<Any>("req-deny", false, false, false)), callbacks.decisions)
        assertTrue(callbacks.interrupts.isEmpty())
        composeRule.onNodeWithTag("deny-button").assertIsNotEnabled()
        composeRule.onNodeWithTag("approve-button").assertIsNotEnabled()
    }

    @Test
    fun stopHiddenForHttpHooksCapability() {
        assertStopHiddenForMode(mode = "HTTP_HOOKS", canInterrupt = false)
    }

    @Test
    fun stopHiddenForHttpHooksEvenIfCanInterruptFlagSet() {
        assertStopHiddenForMode(mode = "HTTP_HOOKS", canInterrupt = true)
    }

    @Test
    fun stopHiddenForMockCapability() {
        assertStopHiddenForMode(mode = "MOCK", canInterrupt = true)
    }

    private fun assertStopHiddenForMode(mode: String, canInterrupt: Boolean) {
        val callbacks = RecordedCallbacks()
        composeRule.renderApp(
            CompanionState(
                connected = true,
                connectionStatus = "Connected",
                sessions = listOf(
                    SessionState(
                        sessionId = "hook-sess",
                        repoName = "hook-repo",
                        state = AgentState.APPROVAL_NEEDED,
                        capabilities = Capabilities(canInterrupt = canInterrupt, mode = mode)
                    )
                ),
                pendingApprovals = listOf(toolCard(requestId = "req-hook", sessionId = "hook-sess"))
            ),
            callbacks
        )

        composeRule.onNodeWithTag("deny-stop-button").assertDoesNotExist()
        composeRule.onNodeWithText("Deny & Stop").assertDoesNotExist()
        composeRule.onNodeWithTag("session-stop-button").assertDoesNotExist()
        composeRule.onNodeWithTag("vol-up-hint").assertExists()
        composeRule.onNodeWithTag("vol-down-hint").assertExists()

        composeRule.onNodeWithTag("deny-button").assertIsEnabled().performClick()
        composeRule.waitForIdle()
        assertEquals(listOf(listOf<Any>("req-hook", false, false, false)), callbacks.decisions)
    }

    @Test
    fun sdkCanInterruptShowsDenyStopAndAmbientStop() {
        val denyStopCallbacks = RecordedCallbacks()
        var current by mutableStateOf(
            CompanionState(
                connected = true,
                connectionStatus = "Connected",
                sessions = listOf(
                    SessionState(
                        sessionId = "sdk-sess",
                        repoName = "sdk-repo",
                        state = AgentState.APPROVAL_NEEDED,
                        capabilities = Capabilities(canInterrupt = true, mode = "SDK")
                    )
                ),
                pendingApprovals = listOf(toolCard(requestId = "req-sdk", sessionId = "sdk-sess"))
            )
        )
        composeRule.setContent {
            PocketQoderApp(
                state = current,
                onPair = {},
                onUnpair = {},
                onDecision = { id, approve, allowSession, interrupt ->
                    denyStopCallbacks.decisions.add(listOf(id, approve, allowSession, interrupt))
                },
                onAnswers = { _, _ -> },
                onInterrupt = { denyStopCallbacks.interrupts.add(it) },
                onInteraction = {},
                onModalVisibility = {}
            )
        }

        composeRule.onNodeWithTag("deny-stop-button").assertExists().assertIsEnabled().performClick()
        composeRule.waitForIdle()
        assertEquals(listOf(listOf<Any>("req-sdk", false, false, true)), denyStopCallbacks.decisions)

        // Once actual dismissal arrives and card leaves queue, ambient STOP uses onInterrupt(sessionId).
        composeRule.runOnIdle {
            current = current.copy(pendingApprovals = emptyList())
        }
        composeRule.waitForIdle()

        composeRule.onNodeWithTag("session-stop-button").assertExists().performScrollTo().performClick()
        composeRule.waitForIdle()
        assertEquals(listOf("sdk-sess"), denyStopCallbacks.interrupts)
    }

    @Test
    fun questionsSingleMultiCustomExactMapAndNoToolHints() {
        val callbacks = RecordedCallbacks()
        val questionCard = ApprovalCard(
            sessionId = "sess-q",
            requestId = "req-q1",
            title = "Clarify plan",
            preview = "<b>untrusted html</b>",
            questions = listOf(
                Question(
                    header = "Lang",
                    question = "Which language?",
                    options = listOf(QuestionOption("Kotlin", "JVM"), QuestionOption("Rust", "native"))
                ),
                Question(
                    header = "Targets",
                    question = "Select targets",
                    options = listOf(
                        QuestionOption("Phone", "Handset"),
                        QuestionOption("Tablet", "Large screen"),
                        QuestionOption("TV", "Living room")
                    ),
                    multiSelect = true
                ),
                Question(
                    header = "Notes",
                    question = "Extra instruction",
                    options = listOf(QuestionOption("Default note", "Use default instructions"))
                )
            )
        )
        composeRule.renderApp(
            CompanionState(
                connected = true,
                connectionStatus = "Connected",
                sessions = listOf(SessionState(sessionId = "sess-q", repoName = "myfam")),
                pendingApprovals = listOf(questionCard)
            ),
            callbacks
        )

        // Separate question mode: no tool approve/deny or vol hints.
        composeRule.onNodeWithTag("approve-button").assertDoesNotExist()
        composeRule.onNodeWithTag("deny-button").assertDoesNotExist()
        composeRule.onNodeWithTag("vol-up-hint").assertDoesNotExist()
        composeRule.onNodeWithTag("vol-down-hint").assertDoesNotExist()
        composeRule.onNodeWithText("<b>untrusted html</b>").assertExists()
        composeRule.onNodeWithText("Which language?").assertExists()
        composeRule.onNodeWithTag("submit-answers-button").assertIsNotEnabled()

        // Single select replaces prior selection.
        composeRule.onNodeWithTag("question-option-0-0").performScrollTo().performClick()
        composeRule.onNodeWithTag("question-option-0-0").assertIsSelected()
        composeRule.onNodeWithTag("question-option-0-1").performScrollTo().performClick()
        composeRule.onNodeWithTag("question-option-0-1").assertIsSelected()
        composeRule.onNodeWithTag("question-option-0-0").assertIsNotSelected()

        // Multi select toggles independently.
        composeRule.onNodeWithTag("question-option-1-0").performScrollTo().performClick()
        composeRule.onNodeWithTag("question-option-1-2").performScrollTo().performClick()
        composeRule.onNodeWithTag("question-option-1-0").assertIsSelected()
        composeRule.onNodeWithTag("question-option-1-2").assertIsSelected()
        composeRule.onNodeWithTag("question-option-1-1").assertIsNotSelected()

        // Custom text for remaining question unlocks submit.
        composeRule.onNodeWithTag("question-custom-2").performScrollTo().performTextInput("ship it safely")
        composeRule.onNodeWithTag("submit-answers-button").assertIsEnabled().performClick()
        composeRule.waitForIdle()

        assertEquals(1, callbacks.answers.size)
        val (requestId, answers) = callbacks.answers.single()
        assertEquals("req-q1", requestId)
        assertEquals(setOf("Which language?", "Select targets", "Extra instruction"), answers.keys)
        assertEquals("Rust", answers["Which language?"])
        assertEquals("Phone, TV", answers["Select targets"])
        assertEquals("ship it safely", answers["Extra instruction"])
        assertTrue(callbacks.decisions.isEmpty())
        composeRule.onNodeWithTag("submit-answers-button").assertIsNotEnabled()
    }

    @Test
    fun questionCancelSendsDenyFalseWithoutInterrupt() {
        val callbacks = RecordedCallbacks()
        val card = ApprovalCard(
            sessionId = "sess-q",
            requestId = "req-cancel",
            title = "Question card",
            questions = listOf(
                Question(
                    header = "Pick",
                    question = "Choose an approach",
                    options = listOf(
                        QuestionOption("Approach A", "First approach"),
                        QuestionOption("Approach B", "Second approach")
                    )
                )
            )
        )
        composeRule.renderApp(
            CompanionState(
                connected = true,
                connectionStatus = "Connected",
                pendingApprovals = listOf(card)
            ),
            callbacks
        )

        composeRule.onNodeWithTag("question-option-0-1").performScrollTo().performClick()
        composeRule.onNodeWithTag("cancel-questions-button").assertIsEnabled().performClick()
        composeRule.waitForIdle()

        assertEquals(listOf(listOf<Any>("req-cancel", false, false, false)), callbacks.decisions)
        assertTrue(callbacks.answers.isEmpty())
        assertTrue(callbacks.interrupts.isEmpty())
        composeRule.onNodeWithTag("cancel-questions-button").assertIsNotEnabled()
    }

    @Test
    fun questionAnswersNeverLeakIntoNextRequestCard() {
        val cardA = ApprovalCard(
            sessionId = "sess-q",
            requestId = "req-A",
            title = "First card",
            questions = listOf(
                Question(
                    header = "A",
                    question = "Question A",
                    options = listOf(QuestionOption("Same label", "Same description"))
                )
            )
        )
        val cardB = ApprovalCard(
            sessionId = "sess-q",
            requestId = "req-B",
            title = "Second card",
            questions = listOf(
                Question(
                    header = "B",
                    question = "Question B",
                    options = listOf(QuestionOption("Same label", "Same description"))
                )
            )
        )
        var current by mutableStateOf(
            CompanionState(connected = true, connectionStatus = "Connected", pendingApprovals = listOf(cardA, cardB))
        )
        composeRule.setContent {
            PocketQoderApp(
                state = current,
                onPair = {},
                onUnpair = {},
                onDecision = { _, _, _, _ -> },
                onAnswers = { _, _ -> },
                onInterrupt = {},
                onInteraction = {},
                onModalVisibility = {}
            )
        }

        composeRule.onNodeWithTag("question-option-0-0").performScrollTo().performClick()
        composeRule.onNodeWithTag("question-option-0-0").assertIsSelected()
        composeRule.onNodeWithTag("submit-answers-button").assertIsEnabled()

        composeRule.runOnIdle {
            current = current.copy(pendingApprovals = listOf(cardB))
        }
        composeRule.waitForIdle()

        composeRule.onNodeWithText("Question B").assertExists()
        composeRule.onNodeWithTag("question-option-0-0").assertIsNotSelected()
        composeRule.onNodeWithTag("submit-answers-button").assertIsNotEnabled()
    }

    @Test
    fun sessionInterruptAndBatteryOverheatReadout() {
        val callbacks = RecordedCallbacks()
        composeRule.renderApp(
            CompanionState(
                connected = true,
                connectionStatus = "Connected",
                sessions = listOf(
                    SessionState(
                        sessionId = "s-hot",
                        repoName = "hot-repo",
                        state = AgentState.TOOL_EXEC,
                        activeTool = ToolState("Bash", "./gradlew test"),
                        activeSubagents = 3,
                        filesChanged = 4,
                        activeTasks = 2,
                        capabilities = Capabilities(canInterrupt = true, mode = "SDK")
                    )
                ),
                batteryPercent = 64,
                batteryTemperatureC = 45.3f
            ),
            callbacks
        )

        composeRule.onNodeWithTag("battery-percent-text").assertTextEquals("64%")
        composeRule.onNodeWithTag("battery-temp-text").assertTextEquals("45.3°C")
        composeRule.onNodeWithTag("stat-subagents").assertExists()
        composeRule.onNodeWithTag("stat-files").assertExists()
        composeRule.onNodeWithTag("stat-tasks").assertExists()
        composeRule.onNodeWithTag("active-tool-name").assertExists()

        composeRule.onNodeWithTag("session-stop-button").performScrollTo().assertIsDisplayed().performClick()
        composeRule.waitForIdle()
        assertEquals(listOf("s-hot"), callbacks.interrupts)
        assertTrue(callbacks.interactions.isNotEmpty())
    }

    @Test
    fun tinyLandscapeBoundsAcrossAspectRatios() {
        val viewports: List<Triple<Dp, Dp, String>> = listOf(
            Triple(480.dp, 270.dp, "tiny-16x9"),
            Triple(568.dp, 320.dp, "small-16x9"),
            Triple(780.dp, 360.dp, "phone-19.5x9"),
            Triple(800.dp, 360.dp, "phone-20x9")
        )
        var viewport by mutableStateOf(viewports.first())
        var widthPx = 0f
        var heightPx = 0f
        var minButtonHeightPx = 0f

        composeRule.setContent {
            val d = LocalDensity.current
            widthPx = with(d) { viewport.first.toPx() }
            heightPx = with(d) { viewport.second.toPx() }
            minButtonHeightPx = with(d) { 48.dp.toPx() }
            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.TopStart) {
                Box(modifier = Modifier.size(width = viewport.first, height = viewport.second)) {
                    PocketQoderApp(
                        state = CompanionState(
                            connected = true,
                            connectionStatus = "Connected",
                            sessions = listOf(
                                SessionState(
                                    sessionId = "s1",
                                    repoName = "pocket-qoder",
                                    state = AgentState.APPROVAL_NEEDED,
                                    capabilities = Capabilities(canInterrupt = false, mode = "HTTP_HOOKS")
                                )
                            ),
                            pendingApprovals = listOf(
                                toolCard(requestId = "req-t1", title = "First"),
                                toolCard(requestId = "req-t2", title = "Second")
                            ),
                            batteryPercent = 50,
                            batteryTemperatureC = 36f
                        ),
                        onPair = {},
                        onUnpair = {},
                        onDecision = { _, _, _, _ -> },
                        onAnswers = { _, _ -> },
                        onInterrupt = {},
                        onInteraction = {},
                        onModalVisibility = {}
                    )
                }
            }
        }

        for (vp in viewports) {
            composeRule.runOnIdle { viewport = vp }
            composeRule.waitForIdle()

            assertInBounds("approval-head-badge", widthPx, heightPx)
            assertInBounds("more-pending-text", widthPx, heightPx)
            assertInBounds("approve-button", widthPx, heightPx, minButtonHeightPx)
            assertInBounds("deny-button", widthPx, heightPx, minButtonHeightPx)
            assertInBounds("approval-owner-repo", widthPx, heightPx)
        }
    }
}
