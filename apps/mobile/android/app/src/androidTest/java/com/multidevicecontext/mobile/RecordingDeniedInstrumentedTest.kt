package com.multidevicecontext.mobile

import android.Manifest
import android.app.Activity
import android.app.Instrumentation
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ShortcutManager
import android.os.SystemClock
import android.provider.Settings
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ApplicationProvider
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.action.ViewActions.scrollTo
import androidx.test.espresso.assertion.ViewAssertions.matches
import androidx.test.espresso.matcher.ViewMatchers.isDisplayed
import androidx.test.espresso.matcher.ViewMatchers.withId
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
class RecordingDeniedInstrumentedTest {
    companion object {
        @BeforeClass @JvmStatic fun holdNetworkWork() {
            WorkManagerTestInitHelper.initializeTestWorkManager(ApplicationProvider.getApplicationContext<Context>())
        }
    }

    @get:Rule val microphone = GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO)

    @Test fun deniedNotificationShowsSettingsButTheSameShortcutRecordingSurvivesHomeAndSavesOnce() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = ApplicationProvider.getApplicationContext<Context>()
        assertEquals("Fixture must start with POST_NOTIFICATIONS denied.", PackageManager.PERMISSION_DENIED,
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS))
        assertEquals(RecordingVisibility.APP_BLOCKED, RecordingVisibility.read(context))
        val runtime = VoiceRuntime.get(context)
        val owner = VoiceOwner("synthetic_recording_denied", UUID.randomUUID().toString())
        runtime.verifySession(JSONObject().put("uid", owner.uid)
            .put("device", JSONObject().put("id", owner.deviceId).put("version", 1)
                .put("platform", "android").put("mode", "all")))
        val binding = runtime.configure(owner, VoiceDestination(UUID.randomUUID().toString(), true))
        try {
            val shortcut = context.getSystemService(ShortcutManager::class.java).manifestShortcuts
                .single { it.id == "mdc-record-note" }
            val recorder = instrumentation.startActivitySync(
                Intent(requireNotNull(shortcut.intent)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            ) as VoiceRecordActivity
            fun windowMatches(predicate: (VoiceRecordActivity) -> Boolean): Boolean {
                var matched = false
                instrumentation.runOnMainSync { matched = predicate(recorder) }
                return matched
            }
            try {
                await { runtime.recordingScreenState().startedAt != null }
                val record = runtime.recordingScreenState()
                val itemId = requireNotNull(record.itemId)
                onView(withId(R.id.record_notification_warning)).perform(scrollTo())
                    .check(matches(withText(R.string.voice_notification_hidden_warning)))
                onView(withId(R.id.record_notification_settings)).perform(scrollTo())
                    .check(matches(isDisplayed()))
                val monitor = instrumentation.addMonitor(IntentFilter(Settings.ACTION_APP_NOTIFICATION_SETTINGS),
                    Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null), true)
                try {
                    onView(withId(R.id.record_notification_settings)).perform(click())
                    assertEquals(1, monitor.hits)
                } finally {
                    instrumentation.removeMonitor(monitor)
                }

                instrumentation.uiAutomation.executeShellCommand("input keyevent KEYCODE_HOME").let {
                    android.os.ParcelFileDescriptor.AutoCloseInputStream(it).use { output -> output.readBytes() }
                }
                await { windowMatches { it.lifecycle.currentState == Lifecycle.State.CREATED } }
                SystemClock.sleep(1200)
                assertEquals(itemId, runtime.recordingScreenState().itemId)
                assertEquals(record.startedAt, runtime.recordingScreenState().startedAt)

                instrumentation.runOnMainSync {
                    context.startActivity(Intent(context, VoiceRecordActivity::class.java)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
                }
                await { windowMatches { it.lifecycle.currentState == Lifecycle.State.RESUMED && it.hasWindowFocus() } }
                assertEquals(itemId, runtime.recordingScreenState().itemId)
                assertEquals(record.startedAt, runtime.recordingScreenState().startedAt)
                onView(withId(R.id.record_notification_settings)).perform(scrollTo()).check(matches(isDisplayed()))
                onView(withId(R.id.record_action)).perform(scrollTo(), click())
                await { runtime.recordingScreenState().lastSavedItemId == itemId }
                val pending = runtime.snapshot(owner, binding).getJSONArray("pending")
                assertEquals(1, pending.length())
                assertEquals(itemId, pending.getJSONObject(0).getString("itemId"))
                assertFalse(runtime.isRecording())
                assertEquals(PackageManager.PERMISSION_DENIED, context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS))
            } finally {
                instrumentation.runOnMainSync { if (!recorder.isDestroyed) recorder.finish() }
                await { windowMatches { it.isDestroyed } }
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

    private fun await(condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 8_000
        while (SystemClock.elapsedRealtime() < deadline) {
            if (condition()) return
            SystemClock.sleep(50)
        }
        assertTrue(condition())
    }
}
