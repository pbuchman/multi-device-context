package com.multidevicecontext.mobile

import android.Manifest
import android.content.Context
import android.os.SystemClock
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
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
        assertEquals(1, runtime.snapshot(owner, freshBinding).getJSONArray("pending").length())
        runtime.signOut(setOf(itemId))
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

    private fun await(condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 8_000
        while (!condition() && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(50)
        assertTrue(condition())
    }
}
