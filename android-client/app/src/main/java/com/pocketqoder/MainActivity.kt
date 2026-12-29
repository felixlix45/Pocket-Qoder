package com.pocketqoder

import android.content.pm.ActivityInfo
import android.os.Bundle
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.pocketqoder.battery.BatteryMonitor
import com.pocketqoder.hardware.FeedbackController
import com.pocketqoder.hardware.GateContext
import com.pocketqoder.hardware.OledShift
import com.pocketqoder.hardware.VolumeKeyGate
import com.pocketqoder.model.CompanionState
import com.pocketqoder.net.UiEffect
import com.pocketqoder.state.CompanionViewModel
import com.pocketqoder.ui.PocketQoderApp
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {

    private lateinit var viewModel: CompanionViewModel
    private val volumeGate = VolumeKeyGate()

    @Volatile private var hostResumed = false
    @Volatile private var windowFocused = false
    @Volatile private var modalVisible = false

    private var batteryMonitor: BatteryMonitor? = null
    private var feedbackController: FeedbackController? = null
    private var lastAppliedDimmed: Boolean? = null

    private val processObserver = object : DefaultLifecycleObserver {
        override fun onStart(owner: LifecycleOwner) {
            if (::viewModel.isInitialized) viewModel.onProcessForeground()
        }

        override fun onStop(owner: LifecycleOwner) {
            if (::viewModel.isInitialized) viewModel.onProcessBackground()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        requestedOrientation = phoneLandscapeOrientation(resources.configuration.smallestScreenWidthDp)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        window.decorView.setBackgroundColor(android.graphics.Color.BLACK)
        applyCutoutMode()
        applyImmersive()

        viewModel = androidx.lifecycle.ViewModelProvider(
            this,
            CompanionViewModel.factory(application),
        )[CompanionViewModel::class.java]
        viewModel.start()

        feedbackController = FeedbackController(applicationContext)
        batteryMonitor = BatteryMonitor(applicationContext) { reading ->
            viewModel.updateBattery(reading.percent, reading.temperatureC)
        }

        ProcessLifecycleOwner.get().lifecycle.addObserver(processObserver)

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                launch {
                    viewModel.uiState.collect { state: CompanionState ->
                        applyBrightness(state.dimmed)
                    }
                }
                launch {
                    viewModel.effects.collect { effect ->
                        when (effect) {
                            UiEffect.NewApprovalAlert -> feedbackController?.onNewApproval()
                            is UiEffect.DecisionConfirmed -> feedbackController?.onDecisionConfirmed(effect.approve)
                            UiEffect.InterruptSent -> feedbackController?.onInterruptSent()
                            UiEffect.ActionFailed -> feedbackController?.onActionFailed()
                        }
                    }
                }
            }
        }

        setContent {
            val state by viewModel.uiState.collectAsStateWithLifecycle()
            var shiftX by rememberSaveable { mutableIntStateOf(0) }
            var shiftY by rememberSaveable { mutableIntStateOf(0) }

            androidx.compose.runtime.LaunchedEffect(Unit) {
                while (isActive) {
                    delay(OledShift.SHIFT_INTERVAL_MS)
                    val next = OledShift.nextOffset(previous = OledShift.OffsetDp(shiftX, shiftY))
                    shiftX = next.x
                    shiftY = next.y
                }
            }

            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color(0xFF000000)),
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(OledShift.OUTER_MARGIN_DP.dp)
                        .offset(x = shiftX.dp, y = shiftY.dp),
                ) {
                    PocketQoderApp(
                        state = state,
                        onPair = { config -> viewModel.pair(config) },
                        onUnpair = { viewModel.unpair() },
                        onDecision = { requestId, approve, allowForSession, interrupt ->
                            viewModel.onDecision(requestId, approve, allowForSession, interrupt)
                        },
                        onAnswers = { requestId, answers -> viewModel.onAnswers(requestId, answers) },
                        onInterrupt = { sessionId -> viewModel.onInterrupt(sessionId) },
                        onInteraction = { viewModel.onUserInteraction() },
                        onModalVisibility = { visible ->
                            modalVisible = visible
                            viewModel.onModalVisibility(visible)
                        },
                        modifier = Modifier.fillMaxSize(),
                    )
                }
            }
        }
    }

    override fun onStart() {
        super.onStart()
        batteryMonitor?.start()
    }

    override fun onResume() {
        super.onResume()
        windowFocused = hasWindowFocus()
        hostResumed = true
        volumeGate.clear()
        viewModel.setHostForeground(true)
        applyImmersive()
        lastAppliedDimmed?.let { applyBrightness(it, force = true) }
    }

    override fun onPause() {
        hostResumed = false
        volumeGate.clear()
        viewModel.setHostForeground(false)
        super.onPause()
    }

    override fun onStop() {
        batteryMonitor?.stop()
        super.onStop()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        windowFocused = hasFocus
        if (!hasFocus) {
            volumeGate.clear()
        } else {
            applyImmersive()
        }
    }

    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        if (::viewModel.isInitialized &&
            ev.actionMasked == MotionEvent.ACTION_DOWN &&
            viewModel.uiState.value.dimmed
        ) {
            viewModel.onUserInteraction()
        }
        return super.dispatchTouchEvent(ev)
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (handleVolumeKey(keyCode, event)) return true
        return super.onKeyDown(keyCode, event)
    }

    override fun onKeyUp(keyCode: Int, event: KeyEvent): Boolean {
        if (handleVolumeKey(keyCode, event)) return true
        return super.onKeyUp(keyCode, event)
    }

    private fun handleVolumeKey(keyCode: Int, event: KeyEvent): Boolean {
        if (!::viewModel.isInitialized || !VolumeKeyGate.isVolumeKey(keyCode)) return false
        val state = viewModel.uiState.value
        val head = state.pendingApprovals.firstOrNull()
        val ctx = GateContext(
            connected = state.connected,
            foreground = hostResumed && lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED),
            windowFocused = windowFocused,
            uiBlocking = modalVisible || viewModel.isModalVisible || state.paired == null,
            head = head,
            headSubmitted = head != null && head.requestId in state.submittedRequestIds,
        )
        val result = when (event.action) {
            KeyEvent.ACTION_DOWN -> volumeGate.onKeyDown(
                keyCode,
                event.repeatCount,
                event.eventTime,
                ctx,
            )
            KeyEvent.ACTION_UP -> volumeGate.onKeyUp(
                keyCode,
                event.isCanceled,
                event.eventTime,
                ctx,
            )
            else -> return false
        }
        if (!result.consumed) return false
        result.decision?.let { decision ->
            viewModel.onDecision(decision.requestId, decision.approve, false, false)
        }
        return true
    }

    private fun applyCutoutMode() {
        val attrs = window.attributes
        attrs.layoutInDisplayCutoutMode =
            WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        window.attributes = attrs
    }

    private fun applyImmersive() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.systemBarsBehavior =
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsetsCompat.Type.systemBars())
    }

    private fun applyBrightness(dimmed: Boolean, force: Boolean = false) {
        if (!force && lastAppliedDimmed == dimmed) return
        lastAppliedDimmed = dimmed
        val params = window.attributes
        params.screenBrightness = if (dimmed) {
            com.pocketqoder.state.DimmingPolicy.DIM_BRIGHTNESS
        } else {
            WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
        }
        window.attributes = params
    }

    override fun onDestroy() {
        ProcessLifecycleOwner.get().lifecycle.removeObserver(processObserver)
        batteryMonitor?.stop()
        batteryMonitor = null
        feedbackController?.release()
        feedbackController = null
        super.onDestroy()
    }
}

internal fun phoneLandscapeOrientation(smallestWidthDp: Int): Int =
    if (smallestWidthDp < 600) {
        ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
    } else {
        ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
    }
