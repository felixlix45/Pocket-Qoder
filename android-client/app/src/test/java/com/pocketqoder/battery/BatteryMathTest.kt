package com.pocketqoder.battery

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BatteryMathTest {

    @Test
    fun `converts tenths of degree Celsius to Float Celsius and amber threshold above 40`() {
        val hot = parseBatteryValues(82, 100, 425)
        assertEquals(82, hot.percent)
        assertEquals(42.5f, hot.temperatureC, 0.0001f)
        assertTrue(hot.isTemperatureAmber)

        val warm = parseBatteryValues(50, 100, 400)
        assertEquals(40.0f, warm.temperatureC, 0.0001f)
        assertFalse(warm.isTemperatureAmber)
        assertTrue(isTemperatureAmber(40.1f))

        val cool = parseBatteryValues(50, 100, 215)
        assertEquals(21.5f, cool.temperatureC, 0.0001f)
        assertFalse(cool.isTemperatureAmber)
    }

    @Test
    fun `handles invalid scale level and missing temperature safely`() {
        assertEquals(-1, parseBatteryValues(50, 0, 300).percent)
        assertEquals(-1, parseBatteryValues(-1, 100, 300).percent)
        val noTemp = parseBatteryValues(50, 100, null)
        assertEquals(50, noTemp.percent)
        assertEquals(0f, noTemp.temperatureC, 0.0001f)
        assertEquals(100, parseBatteryValues(250, 100, 300).percent)
    }
}
