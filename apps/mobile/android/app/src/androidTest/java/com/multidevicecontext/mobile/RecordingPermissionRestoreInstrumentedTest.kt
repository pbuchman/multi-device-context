package com.multidevicecontext.mobile

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.SystemClock
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.action.ViewActions.scrollTo
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import androidx.work.testing.WorkManagerTestInitHelper
import java.util.UUID
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.BeforeClass
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 33)
class RecordingPermissionRestoreInstrumentedTest {
    companion object {
        @BeforeClass @JvmStatic fun holdNetworkWork() {
            WorkManagerTestInitHelper.initializeTestWorkManager(ApplicationProvider.getApplicationContext<Context>())
        }
    }

    @get:Rule val microphone = GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO)

    @Test fun grantingNotificationsWhileAwayRestoresTheSameRecorderCardOnReturn() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = ApplicationProvider.getApplicationContext<Context>()
        val manager = context.getSystemService(NotificationManager::class.java)
        fun postedCard() = manager.activeNotifications.singleOrNull { it.id == RecordingNotification.ID }?.notification
        assertEquals("Fixture must start with POST_NOTIFICATIONS denied.", PackageManager.PERMISSION_DENIED,
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS))
        val runtime = VoiceRuntime.get(context)
        val owner = VoiceOwner("synthetic_recording_permission_restored", UUID.randomUUID().toString())
        runtime.verifySession(JSONObject().put("uid", owner.uid)
            .put("device", JSONObject().put("id", owner.deviceId).put("version", 1)
                .put("platform", "android").put("mode", "all")))
        val binding = runtime.configure(owner, VoiceDestination(UUID.randomUUID().toString(), true))
        try {
            ActivityScenario.launch(VoiceLauncherActivity::class.java).use { scenario ->
                onView(withText(R.string.voice_record)).perform(scrollTo(), click())
                await("Microphone started") { runtime.recordingScreenState().startedAt != null }
                val record = runtime.recordingScreenState()
                val itemId = requireNotNull(record.itemId)
                val startedAt = requireNotNull(record.startedAt)
                val originalWhen = recordingWhen(startedAt, SystemClock.elapsedRealtime(), System.currentTimeMillis())
                assertNull(postedCard())
                scenario.moveToState(Lifecycle.State.CREATED)
                SystemClock.sleep(1200)

                instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
                await("Android notification policy enabled") { RecordingVisibility.read(context) == RecordingVisibility.AVAILABLE }
                scenario.moveToState(Lifecycle.State.RESUMED)

                await("Card restored with the running chronometer") {
                    postedCard()?.extras?.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER) == true
                }
                val card = requireNotNull(postedCard())
                assertEquals(itemId, runtime.recordingScreenState().itemId)
                assertEquals(startedAt, runtime.recordingScreenState().startedAt)
                assertTrue("Restored card must use the original start, not the moment of grant.",
                    kotlin.math.abs(originalWhen - card.`when`) < 250L)
                assertEquals(Notification.VISIBILITY_PUBLIC, card.visibility)
                assertEquals(context.getString(R.string.voice_stop), card.actions.single().title.toString())
                assertEquals(RecordingNotification.dismissal(context, itemId), card.deleteIntent)

                scenario.onActivity { card.actions.single().actionIntent.send() }
                await("Same note saved and card removed") {
                    runtime.recordingScreenState().lastSavedItemId == itemId && postedCard() == null
                }
                val pending = runtime.snapshot(owner, binding).getJSONArray("pending")
                assertEquals(1, pending.length())
                assertEquals(itemId, pending.getJSONObject(0).getString("itemId"))
            }
        } finally {
            val review = runtime.reviewSignOut(owner, owner, binding, null)
            val reviewed = listOf("pending", "active").flatMap { name ->
                val ids = review.getJSONArray(name)
                (0 until ids.length()).map(ids::getString)
            }
            runtime.signOut(reviewed.toSet())
        }
    }

    private fun await(message: String, condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 8_000
        while (SystemClock.elapsedRealtime() < deadline) {
            if (condition()) return
            SystemClock.sleep(50)
        }
        assertTrue(message, condition())
    }
}
