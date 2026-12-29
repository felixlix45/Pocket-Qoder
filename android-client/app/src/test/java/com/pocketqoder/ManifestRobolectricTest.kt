package com.pocketqoder

import android.content.pm.ActivityInfo
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.xmlpull.v1.XmlPullParser

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [30, 36])
class ManifestRobolectricTest {

    @Test
    @Suppress("DEPRECATION")
    fun `manifest has exact permissions backup disabled landscape launcher and network config`() {
        val context = ApplicationProvider.getApplicationContext<android.app.Application>()
        val pm = context.packageManager
        val info = pm.getPackageInfo(
            context.packageName,
            PackageManager.GET_PERMISSIONS or PackageManager.GET_ACTIVITIES or PackageManager.GET_SERVICES,
        )

        val permissions = info.requestedPermissions?.toSet().orEmpty()
        // AGP injects only this app-owned signature permission for non-exported dynamic receivers.
        val ownDynamicReceiverPermission = "${context.packageName}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION"
        assertEquals(
            setOf(
                "android.permission.INTERNET",
                "android.permission.CAMERA",
                "android.permission.VIBRATE",
            ),
            permissions - ownDynamicReceiverPermission,
        )
        assertFalse("android.permission.POST_NOTIFICATIONS" in permissions)
        assertFalse("android.permission.WRITE_SETTINGS" in permissions)
        assertFalse("android.permission.FOREGROUND_SERVICE" in permissions)
        assertTrue(info.services.orEmpty().none { it.exported })

        val appInfo: ApplicationInfo = info.applicationInfo ?: error("Missing applicationInfo")
        assertEquals(0, appInfo.flags and ApplicationInfo.FLAG_ALLOW_BACKUP)

        context.resources.getXml(R.xml.network_security_config).use { parser ->
            var rootName: String? = null
            var sawBaseConfig = false
            var sawSystemTrustAnchor = false
            var event = parser.eventType
            while (event != XmlPullParser.END_DOCUMENT) {
                if (event == XmlPullParser.START_TAG) {
                    when (parser.name) {
                        "network-security-config" -> rootName = parser.name
                        "base-config" -> sawBaseConfig = true
                        "certificates" -> {
                            val src = parser.getAttributeValue("http://schemas.android.com/apk/res/android", "src")
                                ?: parser.getAttributeValue(null, "src")
                            if (src == "system") sawSystemTrustAnchor = true
                        }
                    }
                }
                event = parser.next()
            }
            assertEquals("network-security-config", rootName)
            assertTrue(sawBaseConfig)
            assertTrue(sawSystemTrustAnchor)
        }

        val activityInfo: ActivityInfo = info.activities.orEmpty().single { it.name == MainActivity::class.java.name }
        assertTrue(activityInfo.exported)
        assertEquals(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE, activityInfo.screenOrientation)
    }
}
