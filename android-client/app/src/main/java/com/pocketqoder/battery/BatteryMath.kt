package com.pocketqoder.battery

data class BatteryReading(val percent: Int, val temperatureC: Float) {
    val isTemperatureAmber: Boolean get() = isTemperatureAmber(temperatureC)
}

fun isTemperatureAmber(temperatureC: Float): Boolean = temperatureC > 40f

fun parseBatteryValues(level: Int, scale: Int, temperatureTenthsC: Int?): BatteryReading {
    val percent = if (scale > 0 && level >= 0) {
        ((level.toLong() * 100L) / scale.toLong()).coerceIn(0L, 100L).toInt()
    } else {
        -1
    }
    val tempC = temperatureTenthsC?.let { it / 10f } ?: 0f
    return BatteryReading(percent = percent, temperatureC = tempC)
}
