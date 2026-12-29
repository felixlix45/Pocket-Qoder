package com.pocketqoder.net

import com.pocketqoder.model.CompanionState
import com.pocketqoder.model.PairingConfig
import com.pocketqoder.model.PairingParser
import com.pocketqoder.pairing.PairingStore
import com.pocketqoder.protocol.DownstreamEvent
import com.pocketqoder.protocol.ProtocolCodec
import com.pocketqoder.state.CompanionReducer
import com.pocketqoder.state.DimmingPolicy
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow

class CompanionRepository(
    private val scope: CoroutineScope,
    private val pairingStore: PairingStore,
    private val transport: WsTransport,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val wallTimestampMs: () -> Long = { System.currentTimeMillis() },
    private val monoMs: () -> Long = { System.nanoTime() / 1_000_000L },
    private val jitter: () -> Double = { Math.random() },
) {
    private val _uiState = MutableStateFlow(CompanionState(lastActivityAt = monoMs()))
    val uiState: StateFlow<CompanionState> = _uiState.asStateFlow()

    private val _effects = MutableSharedFlow<UiEffect>(extraBufferCapacity = 32)
    val effects: SharedFlow<UiEffect> = _effects.asSharedFlow()

    private val socketGenerationCounter = AtomicLong(0L)
    @Volatile private var socketGeneration: Long = 0L
    @Volatile private var sessionGeneration: Long = 0L

    @Volatile private var activeSocket: WsConnection? = null
    @Volatile private var transportOpen: Boolean = false
    private var lastInboundAtMs: Long = monoMs()

    private var reconnectAttempt: Int = 0
    private var reconnectJob: Job? = null
    private var heartbeatJob: Job? = null
    private var watchdogJob: Job? = null
    private var backgroundGraceJob: Job? = null
    private var dimLoopJob: Job? = null
    private var loadJob: Job? = null

    private val dimWakeups = Channel<Unit>(Channel.CONFLATED)

    @Volatile private var started = false
    @Volatile private var closed = false
    @Volatile private var backgroundSuspended = false
    @Volatile private var hostForeground: Boolean = true
    @Volatile private var modalVisible: Boolean = false
    @Volatile private var scannerOpen: Boolean = false

    val isModalVisible: Boolean get() = modalVisible

    private fun dimBlockersActive(): Boolean = scannerOpen || modalVisible

    fun start() {
        if (started || closed) return
        started = true
        startDimLoop()

        val genAtStart = sessionGeneration
        loadJob = scope.launch {
            val loaded = try {
                withContext(ioDispatcher) { pairingStore.load() }
            } catch (c: CancellationException) {
                throw c
            } catch (_: Exception) {
                null
            }
            if (closed || genAtStart != sessionGeneration) return@launch
            if (loaded != null) {
                _uiState.value = _uiState.value.copy(
                    paired = loaded,
                    connectionStatus = "Connecting...",
                    error = null,
                )
                connectSocket()
            } else if (_uiState.value.paired == null) {
                _uiState.value = _uiState.value.copy(connectionStatus = "Not paired")
            }
        }
    }

    fun pair(config: PairingConfig) {
        val validated = try {
            PairingParser.validate(config.url, config.token)
        } catch (e: IllegalArgumentException) {
            _uiState.value = _uiState.value.copy(
                error = e.message ?: "Invalid bridge URL or token.",
            )
            emitEffect(UiEffect.ActionFailed)
            return
        }

        sessionGeneration++
        closeActiveSocket(1000, "Re-pairing")
        reconnectJob?.cancel()
        reconnectJob = null
        backgroundGraceJob?.cancel()
        backgroundGraceJob = null
        backgroundSuspended = false
        reconnectAttempt = 0

        val previous = _uiState.value
        _uiState.value = CompanionState(
            connected = false,
            connectionStatus = "Connecting...",
            paired = validated,
            batteryPercent = previous.batteryPercent,
            batteryTemperatureC = previous.batteryTemperatureC,
            lastActivityAt = monoMs(),
            dimmed = false,
            error = null,
        )
        notifyDimWake()

        val gen = sessionGeneration
        scope.launch {
            try {
                withContext(ioDispatcher) { pairingStore.save(validated) }
            } catch (c: CancellationException) {
                throw c
            } catch (_: Exception) {
                if (!closed && gen == sessionGeneration) {
                    _uiState.value = CompanionReducer.onError(
                        _uiState.value,
                        "Could not save pairing securely. Please try again.",
                    )
                }
                return@launch
            }
            if (!closed && gen == sessionGeneration && _uiState.value.paired == validated) {
                connectSocket()
            }
        }
    }

    fun unpair() {
        sessionGeneration++
        closeActiveSocket(1000, "Unpaired")
        reconnectJob?.cancel()
        reconnectJob = null
        backgroundGraceJob?.cancel()
        backgroundGraceJob = null
        backgroundSuspended = false
        reconnectAttempt = 0

        val previous = _uiState.value
        _uiState.value = CompanionState(
            connected = false,
            connectionStatus = "Not paired",
            paired = null,
            batteryPercent = previous.batteryPercent,
            batteryTemperatureC = previous.batteryTemperatureC,
            lastActivityAt = monoMs(),
            dimmed = false,
            error = null,
        )
        notifyDimWake()

        scope.launch {
            try {
                withContext(ioDispatcher) { pairingStore.clear() }
            } catch (c: CancellationException) {
                throw c
            } catch (_: Exception) {
                // State and sockets are already reset; storage retry happens on next pair/unpair.
            }
        }
    }

    fun setHostForeground(foreground: Boolean) {
        hostForeground = foreground
    }

    fun setScannerActive(active: Boolean) {
        if (scannerOpen == active) return
        scannerOpen = active
        val now = monoMs()
        _uiState.value = CompanionReducer.onUserInteraction(_uiState.value, now)
        notifyDimWake()
    }

    fun onModalVisibility(visible: Boolean) {
        modalVisible = visible
        val now = monoMs()
        _uiState.value = CompanionReducer.onUserInteraction(_uiState.value, now)
        notifyDimWake()
    }

    fun onUserInteraction() {
        _uiState.value = CompanionReducer.onUserInteraction(_uiState.value, monoMs())
        notifyDimWake()
    }

    fun updateBattery(percent: Int, temperatureC: Float) {
        _uiState.value = CompanionReducer.onBattery(_uiState.value, percent, temperatureC)
    }

    fun evaluateDimming(nowMs: Long = monoMs()) {
        val current = _uiState.value
        val (lastActivityAt, dimmed) =
            DimmingPolicy.computeDimming(current, current, nowMs, dimBlockersActive())
        if (lastActivityAt != current.lastActivityAt || dimmed != current.dimmed) {
            _uiState.value = current.copy(lastActivityAt = lastActivityAt, dimmed = dimmed)
        }
    }

    fun onProcessBackground() {
        if (closed || backgroundSuspended) return
        backgroundGraceJob?.cancel()
        backgroundGraceJob = scope.launch {
            delay(BACKGROUND_GRACE_MS)
            if (closed || backgroundSuspended) return@launch
            if (_uiState.value.paired == null) return@launch
            backgroundSuspended = true
            reconnectJob?.cancel()
            reconnectJob = null
            closeActiveSocket(1000, "Background grace elapsed")
            _uiState.value = CompanionReducer.onDisconnected(
                _uiState.value,
                status = "Paused in background",
            )
            notifyDimWake()
        }
    }

    fun onProcessForeground() {
        backgroundGraceJob?.cancel()
        backgroundGraceJob = null
        if (closed || _uiState.value.paired == null) return

        if (backgroundSuspended) {
            backgroundSuspended = false
            reconnectAttempt = 0
            reconnectJob?.cancel()
            reconnectJob = null
            if (activeSocket == null) {
                connectSocket()
            }
        } else {
            val conn = activeSocket
            val gen = socketGeneration
            if (conn != null && transportOpen) {
                if (!sendHeartbeat(conn, gen)) {
                    handleSocketDead(
                        conn,
                        gen,
                        status = "Reconnecting...",
                        errorMessage = "Connection lost. Reconnecting.",
                    )
                }
            } else if (activeSocket == null) {
                reconnectAttempt = 0
                reconnectJob?.cancel()
                reconnectJob = null
                connectSocket()
            }
        }
    }

    fun onDecision(requestId: String, approve: Boolean, allowForSession: Boolean, interrupt: Boolean) {
        onUserInteraction()
        val state = _uiState.value
        val conn = activeSocket ?: return
        if (!canSendActions(state, conn)) return

        val card = CompanionReducer.isActionableHead(state, requestId) ?: return
        if (!isWireIdValid(card.sessionId, 256) || !isWireIdValid(card.requestId, 128)) return
        if (approve && card.questions.isNotEmpty()) {
            _uiState.value = CompanionReducer.onError(
                state,
                "Question cards must be answered or cancelled explicitly.",
            )
            emitEffect(UiEffect.ActionFailed)
            return
        }

        val sessionAllow = approve && allowForSession && card.supportsSessionAllow
        val effectiveInterrupt = !approve && interrupt &&
            CompanionReducer.isSessionInterruptCapable(state, card.sessionId)
        val payload = ProtocolCodec.buildApprovalDecision(
            sessionId = card.sessionId,
            requestId = card.requestId,
            approve = approve,
            allowForSession = sessionAllow,
            interrupt = effectiveInterrupt,
            timestamp = wallTimestampMs(),
        )
        sendOrReconnect(conn, payload, onSent = {
            _uiState.value = CompanionReducer.onSubmitted(
                _uiState.value,
                requestId,
                monoMs(),
                dimBlockersActive(),
            )
            notifyDimWake()
            emitEffect(UiEffect.DecisionConfirmed(approve))
        })
    }

    fun onAnswers(requestId: String, answers: Map<String, String>) {
        onUserInteraction()
        val state = _uiState.value
        val conn = activeSocket ?: return
        if (!canSendActions(state, conn)) return

        val card = CompanionReducer.isActionableHead(state, requestId) ?: return
        if (!isWireIdValid(card.sessionId, 256) || !isWireIdValid(card.requestId, 128)) return
        if (!ProtocolCodec.validateAnswers(card, answers)) {
            _uiState.value = CompanionReducer.onError(
                state,
                "Answer every question with non-empty text before sending.",
            )
            emitEffect(UiEffect.ActionFailed)
            return
        }

        val payload = ProtocolCodec.buildQuestionAnswer(
            sessionId = card.sessionId,
            requestId = card.requestId,
            answers = answers,
            timestamp = wallTimestampMs(),
        )
        sendOrReconnect(conn, payload, onSent = {
            _uiState.value = CompanionReducer.onSubmitted(
                _uiState.value,
                requestId,
                monoMs(),
                dimBlockersActive(),
            )
            notifyDimWake()
            emitEffect(UiEffect.DecisionConfirmed(approve = true))
        })
    }

    fun onInterrupt(sessionId: String) {
        onUserInteraction()
        val state = _uiState.value
        val conn = activeSocket ?: return
        if (!canSendActions(state, conn)) return

        if (sessionId.length !in 1..256) return
        if (!CompanionReducer.isSessionInterruptCapable(state, sessionId)) return

        val payload = ProtocolCodec.buildInterruptSession(sessionId, wallTimestampMs())
        sendOrReconnect(conn, payload, onSent = {
            emitEffect(UiEffect.InterruptSent)
        })
    }

    private fun canSendActions(state: CompanionState, conn: WsConnection?): Boolean {
        return !closed &&
            hostForeground &&
            state.connected &&
            conn != null &&
            transportOpen &&
            conn === activeSocket
    }

    private fun isWireIdValid(value: String, maxLen: Int): Boolean =
        value.isNotBlank() && value.length <= maxLen

    private fun sendOrReconnect(conn: WsConnection, payload: String, onSent: () -> Unit) {
        val sent = try {
            conn.send(payload)
        } catch (_: Exception) {
            false
        }
        if (sent) {
            onSent()
        } else {
            emitEffect(UiEffect.ActionFailed)
            handleSocketDead(
                conn,
                socketGeneration,
                status = "Reconnecting...",
                errorMessage = "Connection lost. Reconnecting.",
            )
        }
    }

    private fun emitEffect(effect: UiEffect) {
        _effects.tryEmit(effect)
    }

    private fun connectSocket() {
        if (closed) return
        val config = _uiState.value.paired ?: return
        if (activeSocket != null) return

        reconnectJob?.cancel()
        reconnectJob = null
        closeActiveSocket(1000, "Superseded")

        val myGen = socketGeneration
        val listener = object : WsListener {
            override fun onOpen(connection: WsConnection) {
                scope.launch {
                    if (closed || myGen != socketGeneration || activeSocket !== connection) return@launch
                    transportOpen = true
                    lastInboundAtMs = monoMs()
                    _uiState.value = CompanionReducer.onSyncing(_uiState.value, monoMs())
                    notifyDimWake()
                    startHeartbeatLoop(connection, myGen)
                    startWatchdogLoop(connection, myGen)
                    if (!sendHeartbeat(connection, myGen)) {
                        handleSocketDead(
                            connection,
                            myGen,
                            status = "Reconnecting...",
                            errorMessage = "Connection lost. Reconnecting.",
                        )
                    }
                }
            }

            override fun onMessage(connection: WsConnection, text: String) {
                scope.launch {
                    if (closed || myGen != socketGeneration || activeSocket !== connection) return@launch
                    val event = ProtocolCodec.parseDownstream(text)
                    if (event == null) {
                        handleSocketDead(
                            connection,
                            myGen,
                            status = "Reconnecting...",
                            errorMessage = "Invalid bridge message. Reconnecting.",
                        )
                        return@launch
                    }
                    lastInboundAtMs = monoMs()
                    handleDownstream(event)
                }
            }

            override fun onInboundBinary(connection: WsConnection) {
                scope.launch {
                    if (closed || myGen != socketGeneration || activeSocket !== connection) return@launch
                    handleSocketDead(
                        connection,
                        myGen,
                        status = "Reconnecting...",
                        errorMessage = "Unexpected binary frame. Reconnecting.",
                    )
                }
            }

            override fun onClosed(connection: WsConnection, code: Int, reason: String) {
                scope.launch {
                    if (closed || myGen != socketGeneration || activeSocket !== connection) return@launch
                    val (status, err) = closeDiagnostics(code)
                    handleSocketDead(connection, myGen, status, err)
                }
            }

            override fun onFailure(connection: WsConnection, error: Throwable) {
                scope.launch {
                    if (closed || myGen != socketGeneration || activeSocket !== connection) return@launch
                    handleSocketDead(
                        connection,
                        myGen,
                        status = "Reconnecting...",
                        errorMessage = "Connection failed. Retrying.",
                    )
                }
            }
        }

        try {
            val conn = transport.connect(WsRequest(config.url, config.token), listener)
            activeSocket = conn
            transportOpen = false
            lastInboundAtMs = monoMs()
            _uiState.value = CompanionReducer.onConnecting(_uiState.value, "Connecting...")
            notifyDimWake()
        } catch (_: Exception) {
            _uiState.value = CompanionReducer.onDisconnected(
                _uiState.value,
                status = "Reconnecting...",
                error = "Could not open WebSocket. Retrying.",
            )
            if (!closed && _uiState.value.paired != null && !backgroundSuspended) {
                scheduleReconnect()
            }
        }
    }

    private fun handleDownstream(event: DownstreamEvent) {
        val prev = _uiState.value
        val now = monoMs()
        when (event) {
            is DownstreamEvent.Snapshot -> {
                val wasConnected = prev.connected
                val existingIds = prev.pendingApprovals.mapTo(HashSet()) { it.requestId }
                _uiState.value = CompanionReducer.onSnapshot(
                    prev,
                    event.sessions,
                    event.pendingApprovals,
                    now,
                    dimBlockersActive(),
                )
                if (!wasConnected) {
                    reconnectAttempt = 0
                    reconnectJob?.cancel()
                    reconnectJob = null
                }
                val newIds = _uiState.value.pendingApprovals.any { it.requestId !in existingIds }
                if (newIds) emitEffect(UiEffect.NewApprovalAlert)
            }
            is DownstreamEvent.AgentStateUpdate -> {
                if (!prev.connected) return
                _uiState.value = CompanionReducer.onAgentState(prev, event.session, now, dimBlockersActive())
            }
            is DownstreamEvent.ApprovalUpsert -> {
                if (!prev.connected) return
                val isNew = prev.pendingApprovals.none { it.requestId == event.card.requestId }
                _uiState.value = CompanionReducer.onApprovalRequired(prev, event.card, now, dimBlockersActive())
                if (isNew) emitEffect(UiEffect.NewApprovalAlert)
            }
            is DownstreamEvent.ApprovalDismissed -> {
                if (!prev.connected) return
                _uiState.value = CompanionReducer.onApprovalDismissed(
                    prev,
                    event.requestId,
                    now,
                    dimBlockersActive(),
                )
            }
            is DownstreamEvent.SessionResult -> {
                if (!prev.connected) return
                _uiState.value = CompanionReducer.onSessionResult(prev, event, now, dimBlockersActive())
            }
            DownstreamEvent.ServerHeartbeat -> {
                // Liveness already refreshed via lastInboundAtMs.
            }
        }
        notifyDimWake()
    }

    private fun closeDiagnostics(code: Int): Pair<String, String?> = when (code) {
        4401 -> "Unauthorized" to "Pairing token rejected by bridge. Pair again."
        4403 -> "Forbidden" to "Bridge rejected this client origin."
        4409 -> "Reconnecting..." to "Another companion is connected. Retrying."
        1000 -> "Reconnecting..." to null
        else -> "Reconnecting..." to "Disconnected from bridge. Retrying."
    }

    private fun sendHeartbeat(conn: WsConnection, gen: Long): Boolean {
        if (closed || gen != socketGeneration || activeSocket !== conn) return false
        return try {
            conn.send(ProtocolCodec.buildHeartbeat(wallTimestampMs()))
        } catch (_: Exception) {
            false
        }
    }

    private fun startHeartbeatLoop(conn: WsConnection, myGen: Long) {
        heartbeatJob?.cancel()
        var nextDue = monoMs() + HEARTBEAT_INTERVAL_MS
        heartbeatJob = scope.launch {
            while (isActive && !closed && myGen == socketGeneration && activeSocket === conn) {
                val now = monoMs()
                val waitMs = nextDue - now
                delay(if (waitMs > 0L) waitMs else HEARTBEAT_INTERVAL_MS)
                if (!isActive || closed || myGen != socketGeneration || activeSocket !== conn) break
                if (!transportOpen) continue
                if (!sendHeartbeat(conn, myGen)) {
                    handleSocketDead(
                        conn,
                        myGen,
                        status = "Reconnecting...",
                        errorMessage = "Heartbeat failed. Reconnecting.",
                    )
                    break
                }
                nextDue = nextDue + HEARTBEAT_INTERVAL_MS
                if (monoMs() - nextDue > HEARTBEAT_INTERVAL_MS) {
                    nextDue = monoMs() + HEARTBEAT_INTERVAL_MS
                }
            }
        }
    }

    private fun startWatchdogLoop(conn: WsConnection, myGen: Long) {
        watchdogJob?.cancel()
        watchdogJob = scope.launch {
            while (isActive && !closed && myGen == socketGeneration && activeSocket === conn) {
                delay(WATCHDOG_CHECK_INTERVAL_MS)
                if (!isActive || closed || myGen != socketGeneration || activeSocket !== conn) break
                val silentFor = monoMs() - lastInboundAtMs
                if (silentFor >= INBOUND_WATCHDOG_TIMEOUT_MS) {
                    // Outbound probes never prove liveness; only real inbound data resets the deadline.
                    handleSocketDead(
                        conn,
                        myGen,
                        status = "Reconnecting...",
                        errorMessage = "Connection timed out. Reconnecting.",
                    )
                    break
                }
            }
        }
    }

    private fun handleSocketDead(
        conn: WsConnection,
        myGen: Long,
        status: String,
        errorMessage: String?,
    ) {
        if (closed || myGen != socketGeneration || activeSocket !== conn) return
        closeActiveSocket(1000, "Connection dead", target = conn, cancelHard = true)
        _uiState.value = CompanionReducer.onDisconnected(_uiState.value, status, errorMessage)
        notifyDimWake()
        if (_uiState.value.paired != null && !backgroundSuspended && !closed) {
            scheduleReconnect()
        }
    }

    private fun scheduleReconnect() {
        if (closed || _uiState.value.paired == null || backgroundSuspended) return
        reconnectJob?.cancel()
        val delayMs = computeBackoffDelayMs(reconnectAttempt)
        reconnectAttempt++
        val genAtSchedule = sessionGeneration
        _uiState.value = _uiState.value.copy(connectionStatus = "Reconnecting...")
        reconnectJob = scope.launch {
            delay(delayMs)
            if (closed || genAtSchedule != sessionGeneration || backgroundSuspended) return@launch
            if (activeSocket == null && _uiState.value.paired != null) {
                reconnectJob = null
                connectSocket()
            }
        }
    }

    fun computeBackoffDelayMs(attempt: Int, jitterFraction: Double = jitter()): Long {
        val exponent = attempt.coerceIn(0, 5)
        val base = minOf(MAX_RECONNECT_DELAY_MS, INITIAL_RECONNECT_DELAY_MS shl exponent)
        val factor = 0.5 + 0.5 * jitterFraction.coerceIn(0.0, 1.0)
        return minOf(MAX_RECONNECT_DELAY_MS, (base * factor).toLong()).coerceAtLeast(1L)
    }

    private fun closeActiveSocket(
        code: Int,
        reason: String,
        target: WsConnection? = activeSocket,
        cancelHard: Boolean = false,
    ) {
        socketGeneration = socketGenerationCounter.incrementAndGet()
        if (target != null && activeSocket === target) {
            activeSocket = null
        } else if (target == null) {
            activeSocket = null
        }
        transportOpen = false
        heartbeatJob?.cancel()
        heartbeatJob = null
        watchdogJob?.cancel()
        watchdogJob = null
        if (target != null) {
            try {
                if (cancelHard) target.cancel() else target.close(code, reason)
            } catch (_: Exception) {
                // Socket teardown is best-effort; callbacks are already invalidated by generation.
            }
        }
    }

    private fun startDimLoop() {
        dimLoopJob?.cancel()
        dimLoopJob = scope.launch {
            while (isActive && !closed) {
                val state = _uiState.value
                val now = monoMs()
                val eligible = DimmingPolicy.isIdleEligible(
                    state.connected,
                    state.sessions,
                    state.pendingApprovals,
                    dimBlockersActive(),
                )
                if (!eligible || state.lastActivityAt <= 0L) {
                    if (state.dimmed) {
                        _uiState.value = state.copy(dimmed = false)
                    }
                    dimWakeups.receive()
                } else {
                    val waitMs = (state.lastActivityAt + IDLE_DIM_TIMEOUT_MS - now).coerceAtLeast(1L)
                    withTimeoutOrNull(waitMs) { dimWakeups.receive() }
                    evaluateDimming(monoMs())
                }
            }
        }
    }

    private fun notifyDimWake() {
        dimWakeups.trySend(Unit)
    }

    fun close() {
        if (closed) return
        closed = true
        sessionGeneration++
        reconnectJob?.cancel()
        backgroundGraceJob?.cancel()
        loadJob?.cancel()
        dimLoopJob?.cancel()
        closeActiveSocket(1000, "Closing", cancelHard = true)
        dimWakeups.close()
    }

    companion object {
        const val INITIAL_RECONNECT_DELAY_MS: Long = 1_000L
        const val MAX_RECONNECT_DELAY_MS: Long = 30_000L
        const val HEARTBEAT_INTERVAL_MS: Long = 15_000L
        const val INBOUND_WATCHDOG_TIMEOUT_MS: Long = 45_000L
        const val WATCHDOG_CHECK_INTERVAL_MS: Long = 5_000L
        const val BACKGROUND_GRACE_MS: Long = 45_000L
        const val IDLE_DIM_TIMEOUT_MS: Long = DimmingPolicy.IDLE_DIM_TIMEOUT_MS
    }
}
