package com.multidevicecontext.mobile

import android.provider.Settings
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RecordingVisibilityInstrumentedTest {
    @Test fun appBlockOpensAppNotificationSettingsWithAppDetailsFallback() {
        val intents = RecordingVisibility.APP_BLOCKED.settingsIntents("test.mdc")
        assertEquals(
            listOf(Settings.ACTION_APP_NOTIFICATION_SETTINGS, Settings.ACTION_APPLICATION_DETAILS_SETTINGS),
            intents.map { it.action },
        )
        assertEquals("test.mdc", intents.first().getStringExtra(Settings.EXTRA_APP_PACKAGE))
        assertEquals("package:test.mdc", intents.last().dataString)
    }

    @Test fun channelBlockOpensOnlyTheRecordingChannelWithAppFallbacks() {
        val intents = RecordingVisibility.CHANNEL_BLOCKED.settingsIntents("test.mdc")
        assertEquals(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS, intents.first().action)
        assertEquals("voice-recording", intents.first().getStringExtra(Settings.EXTRA_CHANNEL_ID))
        assertEquals("test.mdc", intents.first().getStringExtra(Settings.EXTRA_APP_PACKAGE))
        assertEquals(Settings.ACTION_APP_NOTIFICATION_SETTINGS, intents[1].action)
        assertTrue(RecordingVisibility.AVAILABLE.settingsIntents("test.mdc").isEmpty())
    }
}
