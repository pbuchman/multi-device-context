package com.multidevicecontext.mobile

import android.Manifest
import android.app.Activity
import android.content.Context
import android.graphics.drawable.GradientDrawable
import android.os.SystemClock
import android.view.View
import android.view.Window
import android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
import android.widget.Button
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import androidx.work.testing.WorkManagerTestInitHelper
import java.util.UUID
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.BeforeClass
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RecordingWindowInstrumentedTest {
    companion object {
        @BeforeClass @JvmStatic fun holdNetworkWork() {
            WorkManagerTestInitHelper.initializeTestWorkManager(ApplicationProvider.getApplicationContext<Context>())
        }
    }

    @get:Rule val microphone = GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO)

    private val runtime = VoiceRuntime.get(ApplicationProvider.getApplicationContext<Context>())
    private val owner = VoiceOwner("synthetic_window_test", UUID.randomUUID().toString())
    private val destination = VoiceDestination(UUID.randomUUID().toString(), true)

    @Suppress("DEPRECATION")
    @Test fun installedVoiceActivitiesUseSharedThemeAndTouchTargets() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val activities = context.packageManager.getPackageInfo(context.packageName,
            android.content.pm.PackageManager.GET_ACTIVITIES).activities.orEmpty()
        val native = activities.filter { it.name.startsWith(context.packageName + ".") && it.name != MainActivity::class.java.name }
        assertTrue(native.isNotEmpty())
        native.forEach { assertEquals(it.name, R.style.AppTheme_NoActionBar, it.themeResource) }

        fun assertTargets(activity: Activity, vararg ids: Int) {
            val minimum = 48 * activity.resources.displayMetrics.density
            ids.forEach { id ->
                val view = activity.findViewById<View>(id)
                assertTrue(view.resources.getResourceEntryName(id),
                    view.isShown && view.width >= minimum - 0.5 && view.height >= minimum - 0.5)
            }
        }

        withAccount { _, _ ->
            ActivityScenario.launch(VoiceLauncherActivity::class.java).use { scenario ->
                InstrumentationRegistry.getInstrumentation().waitForIdleSync()
                scenario.onActivity {
                    assertTargets(it, R.id.launcher_record, R.id.launcher_hands_free, R.id.launcher_pin, R.id.launcher_open)
                    assertStopState(it.findViewById(R.id.launcher_record), false)
                }
            }
            ActivityScenario.launch(VoiceRecordActivity::class.java).use { scenario ->
                InstrumentationRegistry.getInstrumentation().waitForIdleSync()
                scenario.onActivity {
                    assertTargets(it, R.id.record_action)
                    val action = it.findViewById<View>(R.id.record_action)
                    fun radius() = (action.background.current as GradientDrawable).cornerRadius
                    val resting = radius()
                    action.isPressed = true
                    assertTrue(radius() < resting)
                    action.isPressed = false
                    assertEquals(resting, radius(), 0f)
                }
            }
        }
    }

    @Test fun mainWindowKeepsScreenOnOnlyWhileResumedAndClearsOnStop() {
        withAccount { binding, _ ->
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                assertWindow(scenario, false)
                val itemId = start(scenario, binding)
                assertWindow(scenario, true)
                pauseAndResume(scenario, itemId)
                scenario.recreate()
                assertWindow(scenario, true)
                assertEquals(itemId, runtime.recordingScreenState().itemId)

                SystemClock.sleep(1200)
                runtime.requestStop(itemId)
                assertWindow(scenario, false)
                await { runtime.recordingScreenState().lastSavedItemId == itemId }
            }
        }
    }

    @Test fun nativeRecorderKeepsScreenOnAcrossRecreationAndClearsOnDiscard() {
        withAccount { binding, _ ->
            ActivityScenario.launch(VoiceRecordActivity::class.java).use { scenario ->
                assertWindow(scenario, false)
                scenario.onActivity { assertFalse(it.findViewById<View>(R.id.record_readout).isShown) }
                val itemId = start(scenario, binding)
                assertWindow(scenario, true)
                pauseAndResume(scenario, itemId)
                scenario.recreate()
                assertWindow(scenario, true)
                scenario.onActivity {
                    val timer = it.findViewById<android.widget.Chronometer>(R.id.record_duration)
                    assertTrue(timer.isShown)
                    assertEquals(it.getColor(R.color.mdc_on_primary_container), timer.currentTextColor)
                    assertTrue(it.findViewById<View>(R.id.record_meter).isShown)
                    assertStopState(it.findViewById(R.id.record_action), true)
                }
                assertEquals(itemId, runtime.recordingScreenState().itemId)

                assertTrue(runtime.cancelFromLauncher(itemId))
                assertWindow(scenario, false)
                scenario.onActivity {
                    assertFalse(it.findViewById<View>(R.id.record_readout).isShown)
                    assertStopState(it.findViewById(R.id.record_action), false)
                }
                assertFalse(runtime.isRecording())
            }
        }
    }

    @Test fun notificationControlPanelClearsTheFlagAfterAccessIsLost() {
        withAccount { binding, revoke ->
            ActivityScenario.launch(VoiceLauncherActivity::class.java).use { scenario ->
                assertWindow(scenario, false)
                start(scenario, binding)
                assertWindow(scenario, true)
                scenario.onActivity { assertStopState(it.findViewById(R.id.launcher_record), true) }

                revoke()
                assertWindow(scenario, false)
                scenario.onActivity {
                    val action = it.findViewById<Button>(R.id.launcher_record)
                    assertFalse(action.isEnabled)
                    assertStopState(action, false)
                }
                assertFalse(runtime.isRecording())
            }
        }
    }

    private fun assertStopState(button: Button, active: Boolean) {
        assertEquals(active, button.isActivated)
        assertEquals(active, button.compoundDrawablesRelative.first() != null)
        if (button.isEnabled) {
            val label = if (active) R.color.mdc_on_error_container else R.color.mdc_on_primary
            assertEquals(button.context.getColor(label), button.currentTextColor)
        }
    }

    private fun withAccount(test: (Long, () -> Unit) -> Unit) {
        runtime.verifySession(JSONObject().put("uid", owner.uid)
            .put("device", JSONObject().put("id", owner.deviceId).put("version", 1)
                .put("platform", "android").put("mode", "all")))
        val binding = runtime.configure(owner, destination)
        var permit: VoiceRuntime.ReviewPermit? = null
        try {
            test(binding) { permit = requireNotNull(runtime.invalidateRenderer(owner, binding)) }
        } finally {
            val review = runtime.reviewSignOut(owner, owner, binding, permit)
            val reviewed = listOf("pending", "active").flatMap { name ->
                val ids = review.getJSONArray(name)
                (0 until ids.length()).map(ids::getString)
            }
            runtime.signOut(reviewed.toSet(), permit?.token)
        }
    }

    private fun <A : Activity> start(scenario: ActivityScenario<A>, binding: Long): String {
        await {
            var focused = false
            scenario.onActivity { focused = it.hasWindowFocus() }
            focused
        }
        lateinit var itemId: String
        scenario.onActivity { itemId = requireNotNull(runtime.toggle(it, owner, binding)) }
        await {
            val state = runtime.recordingScreenState()
            state.itemId == itemId && state.startedAt != null && !state.saving
        }
        return itemId
    }

    private fun <A : Activity> pauseAndResume(scenario: ActivityScenario<A>, itemId: String) {
        lateinit var window: Window
        scenario.onActivity { window = it.window }
        val startingState = runtime.recordingScreenState()
        scenario.moveToState(Lifecycle.State.STARTED)
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            assertFalse(keepsScreenOn(window))
        }
        assertEquals(itemId, runtime.recordingScreenState().itemId)
        scenario.moveToState(Lifecycle.State.CREATED)
        assertEquals(itemId, runtime.recordingScreenState().itemId)
        scenario.moveToState(Lifecycle.State.RESUMED)
        assertWindow(scenario, true)
        val returnedState = runtime.recordingScreenState()
        assertEquals(itemId, returnedState.itemId)
        assertEquals(startingState.startedAt, returnedState.startedAt)
    }

    private fun <A : Activity> assertWindow(scenario: ActivityScenario<A>, expected: Boolean) {
        InstrumentationRegistry.getInstrumentation().waitForIdleSync()
        scenario.onActivity { assertEquals(expected, keepsScreenOn(it.window)) }
    }

    private fun keepsScreenOn(window: Window) = window.attributes.flags and FLAG_KEEP_SCREEN_ON != 0

    private fun await(condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 8_000
        while (SystemClock.elapsedRealtime() < deadline) {
            if (condition()) return
            SystemClock.sleep(50)
        }
        assertTrue(condition())
    }
}
