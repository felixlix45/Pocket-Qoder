package com.pocketqoder.battery

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build

class BatteryMonitor(
    context: Context,
    private val onReading: (BatteryReading) -> Unit,
) {
    private val appContext: Context = context.applicationContext ?: context
    private var receiver: BroadcastReceiver? = null

    @Synchronized
    fun start() {
        if (receiver != null) return
        val filter = IntentFilter(Intent.ACTION_BATTERY_CHANGED)
        try {
            appContext.registerReceiver(null, filter)?.let { sticky ->
                onReading(parseIntent(sticky))
            }
        } catch (_: Exception) {
            // Sticky broadcast may be absent on emulators; ongoing updates will follow.
        }

        val r = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                if (intent?.action != Intent.ACTION_BATTERY_CHANGED) return
                try {
                    onReading(parseIntent(intent))
                } catch (_: Exception) {
                    // Ignore malformed broadcast extras.
                }
            }
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                appContext.registerReceiver(r, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                @Suppress("DEPRECATION")
                appContext.registerReceiver(r, filter)
            }
            receiver = r
        } catch (_: Exception) {
            receiver = null
        }
    }

    @Synchronized
    fun stop() {
        val r = receiver ?: return
        receiver = null
        try {
            appContext.unregisterReceiver(r)
        } catch (_: IllegalArgumentException) {
            // Already unregistered by system/context teardown.
        }
    }

    val isRunning: Boolean get() = receiver != null

    companion object {
        fun parseIntent(intent: Intent): BatteryReading {
            val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
            val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
            val temp = if (intent.hasExtra(BatteryManager.EXTRA_TEMPERATURE)) {
                intent.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0)
            } else {
                null
            }
            return parseBatteryValues(level, scale, temp)
        }
    }
}
