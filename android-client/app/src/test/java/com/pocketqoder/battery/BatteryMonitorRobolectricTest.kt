package com.pocketqoder.battery

import android.app.Application
import android.content.Intent
import android.os.BatteryManager
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [30, 36])
class BatteryMonitorRobolectricTest {

    private fun batteryIntent(level: Int, scale: Int, tempTenths: Int) =
        Intent(Intent.ACTION_BATTERY_CHANGED)
            .putExtra(BatteryManager.EXTRA_LEVEL, level)
            .putExtra(BatteryManager.EXTRA_SCALE, scale)
            .putExtra(BatteryManager.EXTRA_TEMPERATURE, tempTenths)
            .putExtra(BatteryManager.EXTRA_STATUS, BatteryManager.BATTERY_STATUS_DISCHARGING)

    @Test
    fun `parseIntent converts extras to percent and Celsius Float`() {
        val reading = BatteryMonitor.parseIntent(batteryIntent(64, 100, 398))
        assertEquals(64, reading.percent)
        assertEquals(39.8f, reading.temperatureC, 0.0001f)
        assertFalse(reading.isTemperatureAmber)

        val hot = BatteryMonitor.parseIntent(batteryIntent(64, 100, 401))
        assertEquals(40.1f, hot.temperatureC, 0.0001f)
        assertTrue(hot.isTemperatureAmber)
    }

    @Test
    fun `receiver registers with lifecycle receives updates and unregisters cleanly`() {
        val context = ApplicationProvider.getApplicationContext<Application>()
        context.sendStickyBroadcast(batteryIntent(77, 100, 355))

        val readings = mutableListOf<BatteryReading>()
        val monitor = BatteryMonitor(context) { readings.add(it) }

        monitor.start()
        assertTrue(monitor.isRunning)
        assertTrue(readings.isNotEmpty())
        assertTrue(readings.all { it.percent == 77 && it.temperatureC == 35.5f })
        val countAfterStart = readings.size
        monitor.start()
        assertEquals(countAfterStart, readings.size)

        context.sendBroadcast(batteryIntent(42, 100, 412))
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(readings.any { it.percent == 42 && it.temperatureC == 41.2f })

        monitor.stop()
        assertFalse(monitor.isRunning)
        val countAfterStop = readings.size
        context.sendBroadcast(batteryIntent(10, 100, 300))
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(countAfterStop, readings.size)

        monitor.stop()
        monitor.start()
        assertTrue(monitor.isRunning)
        monitor.stop()
        assertFalse(monitor.isRunning)
    }
}
