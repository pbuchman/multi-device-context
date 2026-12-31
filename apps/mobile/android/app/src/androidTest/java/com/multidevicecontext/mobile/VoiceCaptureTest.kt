package com.multidevicecontext.mobile

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationManager
import android.os.Build
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PermissionInfo
import android.content.pm.ShortcutManager
import android.content.res.Configuration
import android.os.SystemClock
import android.view.KeyEvent
import android.widget.Chronometer
import android.widget.ProgressBar
import android.widget.TextView
import androidx.core.view.WindowCompat
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.Espresso.pressBackUnconditionally
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.assertion.ViewAssertions.doesNotExist
import androidx.test.espresso.assertion.ViewAssertions.matches
import androidx.test.espresso.matcher.ViewMatchers.Visibility.GONE
import androidx.test.espresso.matcher.ViewMatchers.isDisplayed
import androidx.test.espresso.matcher.ViewMatchers.withEffectiveVisibility
import androidx.test.espresso.matcher.ViewMatchers.withId
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import androidx.work.testing.WorkManagerTestInitHelper
import java.io.File
import java.util.UUID
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.BeforeClass
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class VoiceCaptureTest {
    companion object {
        @BeforeClass @JvmStatic fun holdNetworkWork() {
            WorkManagerTestInitHelper.initializeTestWorkManager(ApplicationProvider.getApplicationContext<Context>())
        }
    }

    @get:Rule val microphone = GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO)

    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val runtime = VoiceRuntime.get(context)
    private val owner = VoiceOwner("synthetic_owner", UUID.randomUUID().toString())
    private val chat = VoiceDestination(UUID.randomUUID().toString(), true)

    private fun verify(owner: VoiceOwner, version: Int = 1, mode: String = "all") {
        runtime.verifySession(JSONObject().put("uid", owner.uid)
            .put("device", JSONObject().put("id", owner.deviceId).put("version", version).put("platform", "android").put("mode", mode)))
    }

    @Test fun mainIconShortcutStartsOneFreshChatAndSavesLocallyWhenReopened() {
        val intent = recordShortcutIntent()
        verify(owner, mode = "own")
        val foreign = VoiceDestination(UUID.randomUUID().toString(), false, UUID.randomUUID().toString())
        val binding = runtime.configure(owner, foreign)
        try {
            assertFalse(runtime.canRecord())
            assertFalse(runtime.handsFreeEnabled())
            val capture = ActivityScenario.launch<Activity>(intent).use { scenario ->
                val active = awaitCurrentRecording(binding)
                assertNotEquals(foreign.contextId, active.destination.contextId)
                assertTrue(active.destination.createsContext)
                assertEquals(owner.deviceId, active.destination.originDeviceId)
                onView(withId(R.id.record_title)).check(matches(withText(R.string.voice_record_note_recording)))
                onView(withId(R.id.record_indicator)).check(matches(isDisplayed()))
                onView(withId(R.id.record_status)).check(matches(withEffectiveVisibility(GONE)))
                onView(withId(R.id.voice_input_level)).check(matches(isDisplayed()))
                scenario.recreate()
                assertEquals(active, awaitCurrentRecording(binding))
                active
            }
            ActivityScenario.launch<Activity>(intent).use { scenario ->
                onView(withId(R.id.voice_input_level)).check(matches(isDisplayed()))
                onView(withId(R.id.record_duration)).check(matches(isDisplayed()))
                assertEquals(capture, awaitCurrentRecording(binding))
                SystemClock.sleep(1200)
                scenario.onActivity { assertNotEquals("00:00", it.findViewById<Chronometer>(R.id.record_duration).text.toString()) }
                onView(withText(R.string.voice_record_note_stop)).perform(click())
                await {
                    val state = runtime.snapshot(owner, binding)
                    !state.optBoolean("recording") && state.getJSONArray("pending").length() == 1
                }
                val note = runtime.snapshot(owner, binding).getJSONArray("pending").getJSONObject(0)
                assertEquals(capture.itemId, note.getString("itemId"))
                assertEquals(capture.destination.contextId, note.getString("contextId"))
                assertTrue(note.getBoolean("createsContext"))
                assertFalse(runtime.canRecord())
            }
            ActivityScenario.launch<Activity>(intent).use {
                val next = awaitCurrentRecording(binding)
                assertNotEquals(capture.destination.contextId, next.destination.contextId)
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

    @Test fun mainIconShortcutOpensAnExistingLegacyCapture() {
        val intent = recordShortcutIntent()
        verify(owner)
        val binding = runtime.configure(owner, chat)
        try {
            val capture = ActivityScenario.launch(VoiceLauncherActivity::class.java).use {
                onView(withText(R.string.voice_record)).perform(click())
                awaitCurrentRecording(binding)
            }
            ActivityScenario.launch<Activity>(intent).use {
                onView(withId(R.id.voice_input_level)).check(matches(isDisplayed()))
                assertEquals(capture, awaitCurrentRecording(binding))
                assertEquals(chat.contextId, capture.destination.contextId)
            }
        } finally {
            runtime.signOut(runtime.snapshot(owner, binding).optString("itemId").let(::setOf))
        }
    }

    @Test fun shortcutCountdownOpensTheFreshOfflineChatFromAColdMainActivity() {
        withShortcutAccount { binding ->
            ActivityScenario.launch<Activity>(recordShortcutIntent()).use { scenario ->
                val saved = saveFromShortcut(binding)
                assertNotEquals(chat.contextId, saved.destination.contextId)
                onView(withText(R.string.voice_record_note_saved)).check(matches(isDisplayed()))
                assertFalse(runtime.snapshot(owner, binding).has("savedChat"))
                var previousProgress = 3001
                for (seconds in 3 downTo 1) {
                    var progress = 0
                    val label = context.getString(R.string.voice_record_note_countdown, seconds)
                    await {
                        scenario.onActivity {
                            if (it.findViewById<TextView>(R.id.saved_note_countdown).text == label) {
                                progress = it.findViewById<ProgressBar>(R.id.saved_note_progress).progress
                            }
                        }
                        progress > 0
                    }
                    assertTrue(progress < previousProgress)
                    previousProgress = progress
                }

                await { runtime.snapshot(owner, binding).has("savedChat") }
                val route = runtime.snapshot(owner, binding).getJSONObject("savedChat")
                assertEquals(saved.destination.contextId, route.getString("contextId"))
                assertEquals(saved.itemId, route.getString("itemId"))
                assertEquals(saved.itemId, runtime.snapshot(owner, binding).getJSONArray("pending").getJSONObject(0).getString("itemId"))
            }
        }
    }

    @Test fun shortcutOpenNowUsesTheLegacyCaptureEvenAfterTheSelectionChanges() {
        withShortcutAccount { binding ->
            val instrumentation = InstrumentationRegistry.getInstrumentation()
            val main = instrumentation.startActivitySync(
                Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
            val saved = ActivityScenario.launch(VoiceLauncherActivity::class.java).use {
                onView(withText(R.string.voice_record)).perform(click())
                awaitCurrentRecording(binding)
            }
            val nextChat = VoiceDestination(UUID.randomUUID().toString(), true)
            runtime.configure(owner, nextChat)
            ActivityScenario.launch<Activity>(recordShortcutIntent()).use {
                assertEquals(saved, saveFromShortcut(binding))
                onView(withText(R.string.voice_record_note_open_chat)).perform(click())
                await { runtime.snapshot(owner, binding).has("savedChat") }
                instrumentation.runOnMainSync {
                    val resumed = ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                    assertEquals(listOf(main), resumed.filterIsInstance<MainActivity>())
                }
                val route = runtime.snapshot(owner, binding).getJSONObject("savedChat")
                assertEquals(chat.contextId, route.getString("contextId"))
                assertEquals(saved.itemId, route.getString("itemId"))
                assertFalse(runtime.snapshot(null, null, nativeControl = true).has("savedChat"))
                assertFalse(runtime.snapshot(owner, binding + 1).has("savedChat"))
                runtime.acknowledgeSavedChat(owner, binding, nextChat.contextId, saved.itemId)
                assertTrue(runtime.snapshot(owner, binding).has("savedChat"))
                runtime.acknowledgeSavedChat(owner, binding, chat.contextId, saved.itemId)
                assertFalse(runtime.snapshot(owner, binding).has("savedChat"))
            }
        }
    }

    @Test fun shortcutCountdownStaysInTheRecorderWhileBackgroundedAndBackCancelsIt() {
        withShortcutAccount { binding ->
            ActivityScenario.launch<Activity>(recordShortcutIntent()).use { scenario ->
                saveFromShortcut(binding)
                onView(withText(R.string.voice_record_note_saved)).check(matches(isDisplayed()))
                scenario.moveToState(Lifecycle.State.CREATED)
                SystemClock.sleep(3200)
                assertFalse(runtime.snapshot(owner, binding).has("savedChat"))

                scenario.moveToState(Lifecycle.State.RESUMED)
                scenario.onActivity { it.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE }
                await {
                    var rotated = false
                    scenario.onActivity { rotated = it.resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE }
                    rotated
                }
                onView(withText(R.string.voice_record_note_open_chat)).check(matches(isDisplayed()))
                pressBackUnconditionally()
                SystemClock.sleep(3200)
                assertFalse(runtime.snapshot(owner, binding).has("savedChat"))
                assertEquals(1, runtime.snapshot(owner, binding).getJSONArray("pending").length())
            }
        }
    }

    @Test fun changingAccountsClearsAnUnacknowledgedSavedChat() {
        withShortcutAccount { binding ->
            ActivityScenario.launch<Activity>(recordShortcutIntent()).use {
                saveFromShortcut(binding)
                onView(withText(R.string.voice_record_note_open_chat)).perform(click())
                await { runtime.snapshot(owner, binding).has("savedChat") }
                val other = VoiceOwner("another_synthetic_owner", UUID.randomUUID().toString())
                verify(other)
                val otherBinding = runtime.configure(other, VoiceDestination(UUID.randomUUID().toString(), true))
                assertFalse(runtime.snapshot(other, otherBinding).has("savedChat"))
                assertFalse(runtime.snapshot(owner, binding).has("savedChat"))
                verify(owner)
                val rebound = runtime.configure(owner, chat)
                assertFalse(runtime.snapshot(owner, rebound).has("savedChat"))
            }
        }
    }

    @Test fun homeDuringConfirmationDoesNotStartMainActivity() {
        withShortcutAccount { binding ->
            ActivityScenario.launch<Activity>(recordShortcutIntent()).use { scenario ->
                saveFromShortcut(binding)
                onView(withText(R.string.voice_record_note_saved)).check(matches(isDisplayed()))
                val instrumentation = InstrumentationRegistry.getInstrumentation()
                instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_HOME)
                await { scenario.state == Lifecycle.State.CREATED }
                SystemClock.sleep(3200)
                assertEquals(Lifecycle.State.CREATED, scenario.state)
                instrumentation.runOnMainSync {
                    val resumed = ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                    assertTrue(resumed.none { it is MainActivity })
                }
                assertFalse(runtime.snapshot(owner, binding).has("savedChat"))
            }
        }
    }

    @Test fun shortcutShowsRecordingErrorAndNeverOpensChatAfterFailedSave() {
        withShortcutAccount { binding ->
            ActivityScenario.launch<Activity>(recordShortcutIntent()).use {
                val capture = awaitCurrentRecording(binding)
                SystemClock.sleep(1200)
                // Remove the staged audio before requesting the real service commit.
                runtime.discardAudio(capture)
                onView(withText(R.string.voice_record_note_stop)).perform(click())
                await { !runtime.isRecording() }
                onView(withText(R.string.voice_record_note_failed)).check(matches(isDisplayed()))
                SystemClock.sleep(3200)
                assertFalse(runtime.snapshot(owner, binding).has("savedChat"))
                assertEquals(0, runtime.snapshot(owner, binding).getJSONArray("pending").length())
            }
        }
    }

    @Test fun shortcutCanKeepRecordingOrDismissTheDiscardConfirmationWithBack() {
        withShortcutAccount { binding ->
            ActivityScenario.launch<Activity>(recordShortcutIntent()).use { scenario ->
                fun assertRecorderBars() {
                    await {
                        var focused = false
                        scenario.onActivity { focused = it.hasWindowFocus() }
                        focused
                    }
                    scenario.onActivity { activity ->
                        val mode = activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
                        val light = mode != Configuration.UI_MODE_NIGHT_YES
                        val bars = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
                        assertEquals("Status bar on recorder", light, bars.isAppearanceLightStatusBars)
                        assertEquals("Navigation bar on recorder", light, bars.isAppearanceLightNavigationBars)
                    }
                }
                val capture = awaitCurrentRecording(binding)
                assertRecorderBars()
                onView(withText(R.string.voice_record_note_cancel)).perform(click())
                onView(withText(R.string.voice_record_note_keep_recording)).perform(click())
                assertEquals(capture, awaitCurrentRecording(binding))
                assertRecorderBars()

                onView(withText(R.string.voice_record_note_cancel)).perform(click())
                pressBackUnconditionally()
                onView(withText(R.string.voice_record_note_stop)).check(matches(isDisplayed()))
                assertEquals(capture, awaitCurrentRecording(binding))
                assertRecorderBars()
                assertEquals(0, runtime.snapshot(owner, binding).getJSONArray("pending").length())
            }
        }
    }

    @Test fun launcherDismissesStaleConfirmationWhenAnotherSurfaceDiscards() {
        withShortcutAccount { binding ->
            ActivityScenario.launch(VoiceLauncherActivity::class.java).use {
                onView(withId(R.id.record_cancel)).check(matches(withEffectiveVisibility(GONE)))
                onView(withText(R.string.voice_record)).perform(click())
                val capture = awaitCurrentRecording(binding)
                onView(withText(R.string.voice_record_note_cancel)).perform(click())
                assertTrue(runtime.cancel(owner, binding, capture.destination.contextId, capture.itemId))

                onView(withText(R.string.voice_record_note_discard_title)).check(doesNotExist())
                onView(withText(R.string.voice_record_note_discarded)).check(matches(isDisplayed()))
                onView(withText(R.string.voice_record)).perform(click())
                val next = awaitCurrentRecording(binding)
                assertNotEquals(capture.itemId, next.itemId)
                onView(withText(R.string.voice_record_note_cancel)).perform(click())
                onView(withText(R.string.voice_record_note_discard)).perform(click())
                await { !runtime.isRecording() }
                assertEquals(0, runtime.snapshot(owner, binding).getJSONArray("pending").length())
            }
        }
    }

    @Test fun shortcutDiscardReleasesTheRecorderAndPreservesSavedAudio() {
        withShortcutAccount { binding ->
            val savedItemId = recordToQueue(binding)
            ActivityScenario.launch<Activity>(recordShortcutIntent()).use {
                val capture = awaitCurrentRecording(binding)
                val staged = File(context.noBackupFilesDir, "voice/${capture.itemId}.partial")
                assertTrue(staged.isDirectory)
                onView(withText(R.string.voice_record_note_cancel)).perform(click())
                onView(withText(R.string.voice_record_note_discard)).perform(click())

                onView(withText(R.string.voice_record_note_discarded)).check(matches(isDisplayed()))
                onView(withId(R.id.record_cancel)).check(matches(withEffectiveVisibility(GONE)))
                onView(withId(R.id.saved_note_content)).check(matches(withEffectiveVisibility(GONE)))
                assertFalse(runtime.isRecording())
                assertFalse(staged.exists())
                val state = runtime.snapshot(owner, binding)
                assertFalse(state.has("savedChat"))
                val pending = state.getJSONArray("pending")
                assertEquals(1, pending.length())
                assertEquals(savedItemId, pending.getJSONObject(0).getString("itemId"))
                assertTrue(runtime.read(owner, binding, chat.contextId, savedItemId, 0, 32).isNotEmpty())

                onView(withText(R.string.voice_record_note_shortcut)).perform(click())
                assertNotEquals(capture.itemId, awaitCurrentRecording(binding).itemId)
                assertFalse(runtime.cancel(owner, binding, capture.destination.contextId, capture.itemId))
            }
        }
    }

    @Test fun lockScreenCardHasOnlyNeutralContentAndChronometerOnlyAfterStart() {
        val starting = RecordingNotification.build(context, "test-item", RecordingNotificationState.Starting)
        val active = RecordingNotification.build(
            context, "test-item", RecordingNotificationState.Recording(SystemClock.elapsedRealtime() - 1500L),
        )
        val saving = RecordingNotification.build(context, "test-item", RecordingNotificationState.Saving)

        for ((notice, title) in listOf(
            starting to R.string.voice_starting,
            active to R.string.voice_recording,
            saving to R.string.voice_saving,
        )) {
            // The one public notification is also the unlocked version.
            assertEquals(Notification.VISIBILITY_PUBLIC, notice.visibility)
            assertNull(notice.publicVersion)
            assertEquals(context.getString(title), notice.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString())
            assertNull(notice.extras.getCharSequence(Notification.EXTRA_TEXT))
            assertNull(notice.extras.getCharSequence(Notification.EXTRA_SUB_TEXT))
            assertEquals(RecordingVisibility.CHANNEL_ID, notice.channelId)
            assertTrue(notice.flags and Notification.FLAG_ONGOING_EVENT != 0)
            assertTrue(notice.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
        }

        assertFalse(starting.extras.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER))
        assertTrue(active.extras.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER))
        assertTrue(active.extras.getBoolean(Notification.EXTRA_SHOW_WHEN))
        assertTrue(System.currentTimeMillis() - active.`when` in 1500L..3000L)
        assertFalse(saving.extras.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER))

        val stop = active.actions.single()
        assertEquals(context.getString(R.string.voice_stop), stop.title.toString())
        assertNull(saving.actions)
        assertNotNull(starting.deleteIntent)
        assertEquals(starting.deleteIntent, active.deleteIntent)
        assertEquals(active.deleteIntent, saving.deleteIntent)
        assertNotEquals(active.deleteIntent, stop.actionIntent)
        assertNotEquals(
            active.deleteIntent,
            RecordingNotification.build(context, "next-item", RecordingNotificationState.Starting).deleteIntent,
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            assertFalse(stop.isAuthenticationRequired)
            assertTrue(stop.actionIntent.isImmutable)
        }
    }

    @Test fun notificationStopIsIdempotentAndCannotStopTheNextRecording() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(
                context.packageName, Manifest.permission.POST_NOTIFICATIONS,
            )
        }
        val manager = context.getSystemService(NotificationManager::class.java)
        fun postedCard() = manager.activeNotifications.singleOrNull { it.id == RecordingNotification.ID }?.notification

        withShortcutAccount { binding ->
            val (firstId, staleStop, staleDismissal) = ActivityScenario.launch<Activity>(recordShortcutIntent()).use { scenario ->
                val first = awaitCurrentRecording(binding)
                await { postedCard()?.extras?.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER) == true }
                val initialCard = requireNotNull(postedCard())
                val firstStop = initialCard.actions.single().actionIntent

                scenario.moveToState(Lifecycle.State.CREATED)
                SystemClock.sleep(1200)
                assertEquals(first, runtime.active(first.itemId))
                assertEquals(initialCard.`when`, postedCard()?.`when`)
                scenario.moveToState(Lifecycle.State.RESUMED)

                // Deliver the system callback independently of System UI swipe layout on this emulator.
                scenario.onActivity { initialCard.deleteIntent.send() }
                assertEquals(first, runtime.active(first.itemId))
                scenario.onActivity {
                    firstStop.send()
                    firstStop.send()
                }
                await { runtime.snapshot(owner, binding).getJSONArray("pending").length() == 1 && postedCard() == null }
                onView(withText(R.string.voice_record_note_saved)).check(matches(isDisplayed()))
                assertEquals(first.itemId, runtime.snapshot(owner, binding).getJSONArray("pending")
                    .getJSONObject(0).getString("itemId"))
                Triple(first.itemId, firstStop, initialCard.deleteIntent)
            }

            // Start the next capture via the same launcher shortcut, not from its saved confirmation.
            ActivityScenario.launch<Activity>(recordShortcutIntent()).use { scenario ->
                val second = awaitCurrentRecording(binding)
                assertNotEquals(firstId, second.itemId)
                await { postedCard()?.extras?.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER) == true }
                val secondCard = requireNotNull(postedCard())
                val secondStop = secondCard.actions.single().actionIntent
                assertNotEquals(staleStop, secondStop)
                scenario.onActivity {
                    staleDismissal.send()
                    staleStop.send()
                }
                SystemClock.sleep(1200)
                assertEquals(second, runtime.active(second.itemId))
                assertEquals(secondCard.`when`, postedCard()?.`when`)
                assertEquals(1, runtime.snapshot(owner, binding).getJSONArray("pending").length())

                scenario.onActivity { secondStop.send() }
                await { runtime.snapshot(owner, binding).getJSONArray("pending").length() == 2 && postedCard() == null }
                val saved = runtime.snapshot(owner, binding).getJSONArray("pending")
                assertEquals(setOf(firstId, second.itemId), (0 until saved.length())
                    .map { saved.getJSONObject(it).getString("itemId") }.toSet())
            }
        }
    }

    @Test fun notificationStopDismissesAnOpenDiscardConfirmationAndSaves() {
        withShortcutAccount { binding ->
            ActivityScenario.launch<Activity>(recordShortcutIntent()).use { scenario ->
                val capture = awaitCurrentRecording(binding)
                SystemClock.sleep(1200)
                onView(withText(R.string.voice_record_note_cancel)).perform(click())
                onView(withText(R.string.voice_record_note_discard_title)).check(matches(isDisplayed()))
                scenario.onActivity { it.startService(VoiceRecorderService.stopIntent(it, capture.itemId)) }

                await { runtime.snapshot(owner, binding).getJSONArray("pending").length() == 1 }
                onView(withText(R.string.voice_record_note_discard_title)).check(doesNotExist())
                onView(withText(R.string.voice_record_note_saved)).check(matches(isDisplayed()))
                assertFalse(runtime.cancel(owner, binding, capture.destination.contextId, capture.itemId))
                assertEquals(capture.itemId, runtime.snapshot(owner, binding).getJSONArray("pending")
                    .getJSONObject(0).getString("itemId"))
            }
        }
    }

    @Test fun rendererCancellationRequiresTheCurrentOwnerBindingDestinationAndPhase() {
        withShortcutAccount { binding ->
            ActivityScenario.launch<Activity>(recordShortcutIntent()).use { scenario ->
                val capture = awaitCurrentRecording(binding)
                val contextId = capture.destination.contextId
                val itemId = capture.itemId
                val otherOwner = VoiceOwner(owner.uid, UUID.randomUUID().toString())
                assertFalse(runtime.cancel(otherOwner, binding, contextId, itemId))
                assertFalse(runtime.cancel(owner, binding + 1, contextId, itemId))
                assertFalse(runtime.cancel(owner, binding, chat.contextId, itemId))
                assertFalse(runtime.cancel(owner, binding, contextId, UUID.randomUUID().toString()))
                assertEquals(capture, awaitCurrentRecording(binding))
                assertTrue(runtime.cancel(owner, binding, contextId, itemId))
                assertFalse(runtime.cancel(owner, binding, contextId, itemId))

                onView(withText(R.string.voice_record_note_shortcut)).check(matches(isDisplayed()))
                scenario.onActivity { activity ->
                    synchronized(runtime) {
                        runtime.toggle(activity, owner, binding)
                        val starting = runtime.snapshot(owner, binding)
                        assertTrue(starting.getBoolean("starting"))
                        assertFalse(runtime.cancel(owner, binding, starting.getString("contextId"), starting.getString("itemId")))
                    }
                }
                val next = awaitCurrentRecording(binding)
                assertFalse(runtime.cancel(owner, binding, contextId, itemId))
                SystemClock.sleep(1200)
                synchronized(runtime) {
                    runtime.requestStop(next.itemId)
                    assertTrue(runtime.snapshot(owner, binding).getBoolean("saving"))
                    assertFalse(runtime.cancel(owner, binding, next.destination.contextId, next.itemId))
                }
                await { runtime.snapshot(owner, binding).getJSONArray("pending").length() == 1 }
            }
        }
    }

    private fun withShortcutAccount(test: (Long) -> Unit) {
        verify(owner)
        val binding = runtime.configure(owner, chat)
        try {
            test(binding)
        } finally {
            verify(owner)
            val currentBinding = runtime.configure(owner, chat)
            val review = runtime.reviewSignOut(owner, owner, currentBinding, null)
            val ids = listOf("pending", "active").flatMap { name ->
                val items = review.getJSONArray(name)
                (0 until items.length()).map(items::getString)
            }
            runtime.signOut(ids.toSet())
            val monitor = InstrumentationRegistry.getInstrumentation()
            monitor.runOnMainSync {
                val activities = ActivityLifecycleMonitorRegistry.getInstance()
                for (stage in Stage.entries) {
                    activities.getActivitiesInStage(stage).filterIsInstance<MainActivity>().forEach { it.finish() }
                }
            }
        }
    }

    private fun saveFromShortcut(binding: Long): VoiceCapture {
        val capture = awaitCurrentRecording(binding)
        SystemClock.sleep(1200)
        onView(withText(R.string.voice_record_note_stop)).perform(click())
        await { runtime.snapshot(owner, binding).getJSONArray("pending").length() == 1 }
        return capture
    }

    @Test fun mainIconShortcutRequiresAnAuthorizedInstallation() {
        val intent = recordShortcutIntent()
        verify(owner)
        runtime.signOut(emptySet())
        ActivityScenario.launch<Activity>(intent).use {
            onView(withText(R.string.voice_open_mdc)).check(matches(isDisplayed()))
            assertFalse(runtime.isRecording())
        }
    }

    private fun recordShortcutIntent(): Intent {
        val shortcut = context.getSystemService(ShortcutManager::class.java).manifestShortcuts
            .singleOrNull { it.id == "mdc-record-note" }
        assertNotNull("Record note is published as a static launcher shortcut", shortcut)
        requireNotNull(shortcut)
        assertEquals(ComponentName(context, MainActivity::class.java), shortcut.activity)
        assertTrue(shortcut.isEnabled)
        return requireNotNull(shortcut.intent)
    }

    @Test @SdkSuppress(minSdkVersion = 33)
    fun hardwareToggleOpensRecorderOnceThenOpensTheChatContainingItsSavedNote() {
        val component = ComponentName(context, HardwareVoiceToggleActivity::class.java)
        val permission = requireNotNull(context.packageManager.getActivityInfo(component, 0).permission)
        assertEquals("com.multidevicecontext.mobile.permission.TOGGLE_VOICE", permission)
        assertEquals(PermissionInfo.PROTECTION_SIGNATURE, context.packageManager.getPermissionInfo(permission, 0).protection)

        verify(owner)
        val binding = runtime.configure(owner, chat)
        runtime.enableHandsFree(true)
        fun request(issuedAt: Long = SystemClock.elapsedRealtime()) = Intent().setComponent(component)
            .setAction(HardwareVoiceToggleActivity.ACTION_TOGGLE)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra(HardwareVoiceToggleActivity.EXTRA_LAUNCHED_AT, issuedAt)

        ActivityScenario.launch<Activity>(request()).close()
        assertFalse(runtime.isRecording())
        runtime.enableHandsFree(true, VoiceHandsFreeSource.DUDU_BUTTON)
        ActivityScenario.launch<Activity>(request(SystemClock.elapsedRealtime() - 6_000)).close()
        assertFalse(runtime.isRecording())

        ActivityScenario.launch(VoiceLauncherActivity::class.java).use { previous ->
            val firstPress = request()
            previous.onActivity { it.startActivity(firstPress) }
            val capture = awaitCurrentRecording(binding)
            assertEquals(chat.contextId, capture.destination.contextId)
            onView(withId(R.id.record_title)).check(matches(withText(R.string.voice_record_note_recording)))
            onView(withId(R.id.record_duration)).check(matches(isDisplayed()))
            onView(withId(R.id.voice_input_level)).check(matches(isDisplayed()))
            SystemClock.sleep(1200)
            context.startActivity(firstPress)
            InstrumentationRegistry.getInstrumentation().waitForIdleSync()
            assertEquals(capture, awaitCurrentRecording(binding))
            val nextChat = VoiceDestination(UUID.randomUUID().toString(), true)
            runtime.configure(owner, nextChat)
            context.startActivity(request())
            await {
                val state = runtime.snapshot(owner, binding)
                !state.optBoolean("recording") && state.has("savedChat")
            }
            val snapshot = runtime.snapshot(owner, binding)
            val saved = snapshot.getJSONArray("pending").getJSONObject(0)
            assertEquals(capture.itemId, saved.getString("itemId"))
            assertEquals(capture.itemId, snapshot.getJSONObject("savedChat").getString("itemId"))
            assertEquals(chat.contextId, snapshot.getJSONObject("savedChat").getString("contextId"))
            await {
                var chatInFront = false
                InstrumentationRegistry.getInstrumentation().runOnMainSync {
                    val resumed = ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                    chatInFront = resumed.any { it is MainActivity && it.hasWindowFocus() } &&
                        resumed.none { it is HardwareVoiceToggleActivity }
                }
                chatInFront
            }
            runtime.signOut(setOf(capture.itemId))
            assertFalse(runtime.handsFreeEnabled(VoiceHandsFreeSource.DUDU_BUTTON))
        }
    }

    @Test fun handsFreeUsesOnlyTheChatOpenAtStart() {
        verify(owner)
        val binding = runtime.configure(owner, chat)
        ActivityScenario.launch(VoiceLauncherActivity::class.java).use { scenario ->
            for (source in VoiceHandsFreeSource.entries) {
                runtime.enableHandsFree(true, source)
                for (state in listOf("closed", "list", "background")) {
                    runtime.configure(owner, chat, chatOpen = state != "list")
                    if (state == "closed") runtime.closeChat()
                    fun press() {
                        SystemClock.sleep(900) // Separate presses beyond the hardware debounce window.
                        scenario.onActivity { runtime.toggle(it, null, null, handsFreeSource = source) }
                    }
                    press()
                    val capture = awaitCurrentRecording(binding)
                    if (state == "background") {
                        assertEquals(chat.contextId, capture.destination.contextId)
                    } else {
                        assertNotEquals(chat.contextId, capture.destination.contextId)
                        assertTrue(capture.destination.createsContext)
                        assertEquals(owner.deviceId, capture.destination.originDeviceId)
                    }
                    runtime.configure(owner, VoiceDestination(UUID.randomUUID().toString(), true))
                    press()
                    await { !runtime.isRecording() }
                    val pending = runtime.snapshot(owner, binding).getJSONArray("pending")
                    assertTrue((0 until pending.length()).any {
                        val item = pending.getJSONObject(it)
                        item.getString("itemId") == capture.itemId &&
                            item.getString("contextId") == capture.destination.contextId
                    })
                }
                runtime.enableHandsFree(false, source)
            }
        }
        runtime.signOut(runtime.snapshot(owner, binding).getJSONArray("pending").let { pending ->
            (0 until pending.length()).map { pending.getJSONObject(it).getString("itemId") }.toSet()
        })
    }

    @Test fun launcherRecordsDurableAacAndSignOutRequiresCurrentInventory() {
        verify(owner)
        val binding = runtime.configure(owner, chat)
        ActivityScenario.launch(VoiceLauncherActivity::class.java).use {
            onView(withText(R.string.voice_record)).perform(click())
            await { runtime.snapshot(owner, binding).let { it.optBoolean("recording") && !it.optBoolean("starting") } }
            val itemId = runtime.snapshot(owner, binding).getString("itemId")
            assertThrows(NativeSignOutReviewRequired::class.java) { runtime.signOut(emptySet()) }
            assertTrue(runtime.isRecording())
            SystemClock.sleep(1200)
            onView(withText(R.string.voice_stop)).perform(click())
            await {
                val snapshot = runtime.snapshot(owner, binding)
                !snapshot.optBoolean("recording") && snapshot.getJSONArray("pending").length() == 1
            }
            val snapshot = runtime.snapshot(owner, binding)
            val note = snapshot.getJSONArray("pending").getJSONObject(0)
            assertEquals(itemId, note.getString("itemId"))
            assertEquals(chat.contextId, note.getString("contextId"))
            assertEquals(VOICE_CONTENT_TYPE, note.getString("contentType"))
            val header = runtime.read(owner, binding, chat.contextId, itemId, 0, 32)
            assertEquals("ftyp", String(header.copyOfRange(4, 8), Charsets.US_ASCII))
            assertThrows(NativeSignOutReviewRequired::class.java) { runtime.signOut(emptySet()) }
            assertEquals(1, runtime.snapshot(owner, binding).getJSONArray("pending").length())
            runtime.signOut(setOf(itemId))
            assertEquals(0, runtime.snapshot(owner, binding).getJSONArray("pending").length())
            assertFalse(runtime.canRecord())
        }
    }

    @Test fun aNewVerifiedOwnerCannotUsePriorRendererBinding() {
        verify(owner)
        val binding = runtime.configure(owner, chat)
        val other = VoiceOwner("other_synthetic_owner", UUID.randomUUID().toString())
        verify(other)
        assertFalse(runtime.canRecord())
        assertThrows(IllegalStateException::class.java) {
            runtime.read(owner, binding, chat.contextId, UUID.randomUUID().toString(), 0, 32)
        }
        runtime.configure(other, VoiceDestination(UUID.randomUUID().toString(), true))
        runtime.signOut(emptySet())
    }

    @Test fun activeRecordingCanOnlyBeDiscardedWithTheExactContextAndItem() {
        verify(owner)
        val binding = runtime.configure(owner, chat)
        ActivityScenario.launch(VoiceLauncherActivity::class.java).use {
            onView(withText(R.string.voice_record)).perform(click())
            await { runtime.snapshot(owner, binding).let { it.optBoolean("recording") && !it.optBoolean("starting") } }
            val itemId = runtime.snapshot(owner, binding).getString("itemId")
            runtime.delete(owner, binding, UUID.randomUUID().toString(), itemId)
            assertTrue(runtime.isRecording())
            runtime.delete(owner, binding, chat.contextId, itemId)
            assertFalse(runtime.isRecording())
            assertEquals(0, runtime.snapshot(owner, binding).getJSONArray("pending").length())
            runtime.signOut(emptySet())
        }
    }

    @Test fun launcherMeterHidesInTheBackgroundAndReturnsToTheSameRecording() {
        verify(owner)
        val binding = runtime.configure(owner, chat)
        ActivityScenario.launch(VoiceLauncherActivity::class.java).use { scenario ->
            onView(withId(R.id.voice_input_level)).check(matches(withEffectiveVisibility(GONE)))
            onView(withText(R.string.voice_record)).perform(click())
            val capture = awaitCurrentRecording(binding)
            onView(withId(R.id.voice_input_level)).check(matches(isDisplayed()))
            assertTrue(runtime.levelObservers(capture).isNotEmpty())

            scenario.moveToState(Lifecycle.State.CREATED)
            assertTrue(runtime.levelObservers(capture).isEmpty())
            assertEquals(capture, runtime.active(capture.itemId))

            scenario.moveToState(Lifecycle.State.RESUMED)
            onView(withId(R.id.voice_input_level)).check(matches(isDisplayed()))
            assertTrue(runtime.levelObservers(capture).isNotEmpty())

            runtime.delete(owner, binding, chat.contextId, capture.itemId)
            onView(withId(R.id.voice_input_level)).check(matches(withEffectiveVisibility(GONE)))
            assertTrue(runtime.levelObservers(capture).isEmpty())
        }
        runtime.signOut(emptySet())
    }

    @Test fun recorderSamplesReachOnlyTheCurrentCaptureAndRendererBinding() {
        verify(owner)
        val binding = runtime.configure(owner, chat)
        val samples = LinkedBlockingQueue<Pair<String, Float>>()
        val current: (String, Float) -> Unit = { itemId, level -> samples.add(itemId to level) }
        val unexpected = LinkedBlockingQueue<String>()
        val stale: (String, Float) -> Unit = { itemId, _ -> unexpected.add(itemId) }
        val wrongItem: (String, Float) -> Unit = { itemId, _ -> unexpected.add(itemId) }
        val stateChanges = AtomicInteger()
        val trackStateChanges: () -> Unit = { stateChanges.incrementAndGet() }
        try {
            ActivityScenario.launch(VoiceLauncherActivity::class.java).use { scenario ->
                onView(withText(R.string.voice_record)).perform(click())
                val capture = awaitCurrentRecording(binding)
                scenario.onActivity {
                    runtime.observeLevel(capture.itemId, owner, binding, current)
                    runtime.observeLevel(capture.itemId, owner, binding + 1, stale)
                    runtime.observeLevel(UUID.randomUUID().toString(), owner, binding, wrongItem)
                    runtime.observe(trackStateChanges)
                }
                val sample = requireNotNull(samples.poll(3, TimeUnit.SECONDS))
                assertEquals(capture.itemId, sample.first)
                assertTrue(sample.second in 0f..1f)
                assertTrue(unexpected.isEmpty())
                scenario.onActivity { assertEquals(0, stateChanges.get()) }

                scenario.onActivity {
                    runtime.invalidate()
                    samples.clear()
                }
                assertNull(samples.poll(250, TimeUnit.MILLISECONDS))
                assertTrue(runtime.levelObservers(capture).isEmpty())
            }
        } finally {
            runtime.unobserveLevel(current)
            runtime.unobserveLevel(stale)
            runtime.unobserveLevel(wrongItem)
            runtime.unobserve(trackStateChanges)
            runtime.invalidate()
            runtime.signOut(emptySet())
        }
    }

    @Test fun ownModeHoldsForeignTargetAndCannotPlayOrUploadIt() {
        verify(owner)
        val foreign = VoiceDestination(UUID.randomUUID().toString(), false, UUID.randomUUID().toString())
        val firstBinding = runtime.configure(owner, foreign)
        val itemId = recordToQueue(firstBinding)
        verify(owner, version = 2, mode = "own")
        val ownBinding = runtime.configure(owner, foreign)
        assertFalse(runtime.canRecord())
        assertThrows(VoiceUnavailable::class.java) { runtime.capturePermit(null, null) }

        runtime.configure(owner, chat)
        val state = runtime.snapshot(owner, ownBinding)
        assertEquals(0, state.getJSONArray("pending").length())
        assertEquals(itemId, state.getJSONArray("heldItemIds").getString(0))
        assertThrows(VoiceUnavailable::class.java) { runtime.read(owner, ownBinding, foreign.contextId, itemId, 0, 32) }
        assertThrows(VoiceUnavailable::class.java) { runtime.retry(owner, ownBinding, foreign.contextId, itemId) }
        assertNull(runtime.acquireUpload(itemId))
        assertThrows(NativeSignOutReviewRequired::class.java) { runtime.signOut(emptySet()) }
        runtime.signOut(setOf(itemId))
    }

    @Test fun permissionPermitExpiresWhenSelectionChangesEvenIfUserReturnsToSameChat() {
        verify(owner)
        val binding = runtime.configure(owner, chat)
        val webPermit = runtime.capturePermit(owner, binding)
        val launcherPermit = runtime.capturePermit(null, null)
        runtime.configure(owner, VoiceDestination(UUID.randomUUID().toString(), true))
        runtime.configure(owner, chat)
        ActivityScenario.launch(VoiceLauncherActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                assertThrows(VoiceUnavailable::class.java) { runtime.toggle(activity, owner, binding, permit = webPermit) }
                assertThrows(VoiceUnavailable::class.java) { runtime.toggle(activity, null, null, permit = launcherPermit) }
                assertFalse(runtime.isRecording())
            }
        }
        runtime.signOut(emptySet())
    }

    @Test fun definitiveLoginLossHoldsReviewInventoryUntilFreshNativeExchange() {
        verify(owner)
        val binding = runtime.configure(owner, chat)
        val itemId = recordToQueue(binding)
        val shortcutPermit = runtime.newChatPermit()
        val upload = requireNotNull(runtime.acquireUpload(itemId))
        runtime.needsLogin(upload)
        assertThrows(VoiceUnavailable::class.java) { runtime.configure(owner, chat) }
        ActivityScenario.launch(VoiceLauncherActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                assertThrows(VoiceUnavailable::class.java) { runtime.toggle(activity, owner, binding) }
                assertThrows(VoiceUnavailable::class.java) { runtime.toggle(activity, null, null) }
            }
        }
        val state = runtime.snapshot(owner, binding)
        assertTrue(state.getBoolean("needsLogin"))
        assertEquals(0, state.getJSONArray("pending").length())
        assertEquals(itemId, state.getJSONArray("heldItemIds").getString(0))
        assertThrows(IllegalStateException::class.java) { runtime.read(owner, binding, chat.contextId, itemId, 0, 32) }
        assertNull(runtime.acquireUpload(itemId))
        verify(owner)
        val freshBinding = runtime.configure(owner, chat)
        ActivityScenario.launch(VoiceLauncherActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                val denied = assertThrows(VoiceUnavailable::class.java) { runtime.startNewChat(activity, shortcutPermit) }
                assertEquals("The recording session changed. Tap Record again.", denied.message)
            }
        }
        assertEquals(1, runtime.snapshot(owner, freshBinding).getJSONArray("pending").length())
        runtime.signOut(setOf(itemId))
    }

    @Test fun revokedRendererCanReviewQueuedAudioForSignOut() {
        verify(owner)
        val binding = runtime.configure(owner, chat)
        val itemId = recordToQueue(binding)
        val permit = requireNotNull(runtime.invalidateRenderer(owner, binding))
        val state = runtime.snapshot(null, null, permit = permit)
        assertEquals(0, state.getJSONArray("pending").length())
        assertEquals(itemId, state.getJSONArray("heldItemIds").getString(0))
        assertFalse(state.has("contextId"))
        assertFalse(state.optBoolean("handsFreeEnabled"))
        val review = runtime.reviewSignOut(owner, null, null, permit)
        assertEquals(itemId, review.getJSONArray("pending").getString(0))
        assertEquals(0, review.getJSONArray("active").length())
        val token = review.getString("reviewToken")
        assertThrows(IllegalStateException::class.java) { runtime.read(owner, binding, chat.contextId, itemId, 0, 32) }
        assertThrows(VoiceUnavailable::class.java) { runtime.capturePermit(null, null) }
        assertNull(runtime.acquireUpload(itemId))
        assertThrows(NativeSignOutReviewRequired::class.java) { runtime.signOut(setOf(itemId)) }
        assertThrows(NativeSignOutReviewRequired::class.java) { runtime.signOut(emptySet(), token) }
        runtime.signOut(setOf(itemId), token)
        assertFalse(runtime.snapshot(null, null, permit = permit).has("heldItemIds"))
        runtime.signOut(setOf(itemId), token)
    }

    @Test fun revokedReviewCannotBeUsedAfterRebindOrOwnerSwitch() {
        verify(owner)
        val binding = runtime.configure(owner, chat)
        val itemId = recordToQueue(binding)
        val permit = requireNotNull(runtime.invalidateRenderer(owner, binding))
        val other = VoiceOwner("other_synthetic_owner", UUID.randomUUID().toString())
        assertThrows(VoiceUnavailable::class.java) { runtime.reviewSignOut(other, null, null, permit) }
        verify(other)
        val otherBinding = runtime.configure(other, chat)
        assertFalse(runtime.snapshot(null, null, permit = permit).has("heldItemIds"))
        assertThrows(VoiceUnavailable::class.java) { runtime.reviewSignOut(owner, other, otherBinding, permit) }
        assertThrows(NativeSignOutReviewRequired::class.java) { runtime.signOut(setOf(itemId), permit.token) }
        assertTrue(runtime.canRecord())

        verify(owner)
        val rebound = runtime.configure(owner, chat)
        assertFalse(runtime.snapshot(null, null, permit = permit).has("heldItemIds"))
        assertThrows(NativeSignOutReviewRequired::class.java) { runtime.signOut(setOf(itemId), permit.token) }
        assertEquals(itemId, runtime.reviewSignOut(owner, owner, rebound, null).getJSONArray("pending").getString(0))
        runtime.signOut(setOf(itemId))
    }

    @Test fun deletingFreshDestinationFencesPendingGestureAndOnlyForgetsExactChat() {
        verify(owner)
        val binding = runtime.configure(owner, chat)
        val itemId = recordToQueue(binding)
        runtime.enableHandsFree(true)
        val permit = runtime.capturePermit(owner, binding)
        runtime.delete(owner, binding, UUID.randomUUID().toString(), itemId, forgetContext = true)
        runtime.requireCapturePermit(permit, owner, binding)
        runtime.delete(owner, binding, chat.contextId, itemId, forgetContext = true)
        assertFalse(runtime.canRecord())
        ActivityScenario.launch(VoiceLauncherActivity::class.java).use {
            assertTrue(runtime.handsFreeEnabled())
            onView(withText(R.string.voice_hands_free)).perform(click())
            assertFalse(runtime.handsFreeEnabled())
        }
        assertThrows(VoiceUnavailable::class.java) { runtime.requireCapturePermit(permit, owner, binding) }
        assertEquals(0, runtime.snapshot(owner, binding).getJSONArray("pending").length())
        runtime.signOut(emptySet())
    }

    private fun recordToQueue(binding: Long): String =
        ActivityScenario.launch(VoiceLauncherActivity::class.java).use {
            onView(withText(R.string.voice_record)).perform(click())
            await { runtime.snapshot(owner, binding).let { it.optBoolean("recording") && !it.optBoolean("starting") } }
            val itemId = runtime.snapshot(owner, binding).getString("itemId")
            SystemClock.sleep(1200)
            onView(withText(R.string.voice_stop)).perform(click())
            await { runtime.snapshot(owner, binding).getJSONArray("pending").length() == 1 }
            itemId
        }

    private fun awaitCurrentRecording(binding: Long): VoiceCapture {
        await { runtime.snapshot(owner, binding).let { it.optBoolean("recording") && !it.optBoolean("starting") } }
        return requireNotNull(runtime.active(runtime.snapshot(owner, binding).getString("itemId")))
    }

    private fun await(condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 8_000
        while (!condition() && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(50)
        assertTrue(condition())
    }
}
