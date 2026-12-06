package com.multidevicecontext.mobile

import android.Manifest
import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutManager
import android.os.SystemClock
import android.widget.Chronometer
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.assertion.ViewAssertions.matches
import androidx.test.espresso.matcher.ViewMatchers.Visibility.GONE
import androidx.test.espresso.matcher.ViewMatchers.isDisplayed
import androidx.test.espresso.matcher.ViewMatchers.withEffectiveVisibility
import androidx.test.espresso.matcher.ViewMatchers.withId
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.rule.GrantPermissionRule
import androidx.work.testing.WorkManagerTestInitHelper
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
        val permit = runtime.capturePermit(owner, binding)
        runtime.delete(owner, binding, UUID.randomUUID().toString(), itemId, forgetContext = true)
        runtime.requireCapturePermit(permit, owner, binding)
        runtime.delete(owner, binding, chat.contextId, itemId, forgetContext = true)
        assertFalse(runtime.canRecord())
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
