package com.pocketqoder.hardware

import android.content.Context
import android.media.AudioAttributes
import android.media.SoundPool
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import com.pocketqoder.R
import java.util.Collections

class FeedbackController(context: Context) {
    private val appContext: Context = context.applicationContext ?: context
    private val loadedSamples = Collections.synchronizedSet(HashSet<Int>())
    @Volatile private var released = false

    private val soundPool: SoundPool = SoundPool.Builder()
        .setMaxStreams(3)
        .setAudioAttributes(
            AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build(),
        )
        .build()

    private val alertSampleId: Int
    private val confirmSampleId: Int
    private val denySampleId: Int

    private val vibrator: Vibrator? = resolveVibrator(appContext)

    init {
        soundPool.setOnLoadCompleteListener { _, sampleId, status ->
            if (status == 0) loadedSamples.add(sampleId)
        }
        alertSampleId = soundPool.load(appContext, R.raw.approval_chirp, 1)
        confirmSampleId = soundPool.load(appContext, R.raw.confirm_chime, 1)
        denySampleId = soundPool.load(appContext, R.raw.deny_thud, 1)
    }

    fun onNewApproval() {
        play(alertSampleId)
        vibratePattern(longArrayOf(0L, 22L, 50L, 22L))
    }

    fun onDecisionConfirmed(approve: Boolean) {
        if (approve) {
            play(confirmSampleId)
            vibrateOneShot(22L)
        } else {
            play(denySampleId)
            vibrateOneShot(40L)
        }
    }

    fun onInterruptSent() {
        vibrateOneShot(20L)
    }

    fun onActionFailed() {
        play(denySampleId)
        vibrateOneShot(45L)
    }

    private fun play(sampleId: Int) {
        if (released || sampleId == 0 || sampleId !in loadedSamples) return
        try {
            soundPool.play(sampleId, 1f, 1f, 1, 0, 1f)
        } catch (_: Exception) {
            // Audio playback is best-effort; haptics and UI state remain authoritative.
        }
    }

    private fun vibrateOneShot(durationMs: Long) {
        val v = vibrator ?: return
        if (released) return
        try {
            if (v.hasVibrator()) {
                v.vibrate(VibrationEffect.createOneShot(durationMs, VibrationEffect.DEFAULT_AMPLITUDE))
            }
        } catch (_: Exception) {
            // Haptics may be disabled or unsupported on the host device.
        }
    }

    private fun vibratePattern(timings: LongArray) {
        val v = vibrator ?: return
        if (released) return
        try {
            if (v.hasVibrator()) {
                v.vibrate(VibrationEffect.createWaveform(timings, -1))
            }
        } catch (_: Exception) {
            // Ignore haptic failures.
        }
    }

    @Synchronized
    fun release() {
        if (released) return
        released = true
        try {
            vibrator?.cancel()
        } catch (_: Exception) {
            // Ignore teardown failures.
        }
        try {
            soundPool.release()
        } catch (_: Exception) {
            // Already released.
        }
        loadedSamples.clear()
    }

    companion object {
        private fun resolveVibrator(context: Context): Vibrator? {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val manager = context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
                manager?.defaultVibrator
            } else {
                @Suppress("DEPRECATION")
                context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
            }
        }
    }
}
