package com.multidevicecontext.mobile

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RecordingNotificationStateTest {
    private fun state(
        itemId: String? = "A",
        startedAt: Long? = null,
        saving: Boolean = false,
        failed: Boolean = false,
    ) = VoiceRuntime.RecordingScreenState(itemId, startedAt, saving, false, null, null, failed)

    @Test fun onlySuccessfulStartSuppliesChronometerBase() {
        assertEquals(RecordingNotificationState.Starting, recordingNotificationState("A", state()))
        assertEquals(RecordingNotificationState.Recording(900L), recordingNotificationState("A", state(startedAt = 900L)))
    }

    @Test fun stopBeforeStartAndLateStartWhileSavingHaveNoChronometer() {
        assertEquals(RecordingNotificationState.Saving, recordingNotificationState("A", state(saving = true)))
        assertEquals(RecordingNotificationState.Saving, recordingNotificationState("A", state(startedAt = 900L, saving = true)))
    }

    @Test fun failureCompletionAndPreviousSessionCannotPublish() {
        assertNull(recordingNotificationState("A", state(failed = true)))
        assertNull(recordingNotificationState("A", state(itemId = null)))
        assertNull(recordingNotificationState("A", state(itemId = "B", startedAt = 1000L)))
    }

    @Test fun latePublicationKeepsOriginalClockBase() {
        val originalStartElapsed = 900L
        assertEquals(19_800L, recordingWhen(originalStartElapsed, 1_100L, 20_000L))
        assertEquals(19_800L, recordingWhen(originalStartElapsed, 2_100L, 21_000L))
        assertEquals(20_000L, recordingWhen(900L, 800L, 20_000L))
    }
    @Test fun startupDismissalBlocksUpdatesButDoesNotOwnTheNextSession() {
        val session = RecordingNotificationPresentation()
        session.begin("A")
        assertEquals(RecordingNotificationUpdate.WAIT, session.update("A", false, false, false))
        session.dismiss("A")
        assertEquals(RecordingNotificationUpdate.SKIP, session.update("A", true, false, false))
        assertEquals(RecordingNotificationUpdate.SKIP, session.update("A", true, true, true))

        session.begin("B")
        session.dismiss("A")
        assertEquals(RecordingNotificationUpdate.SKIP, session.update("A", true, false, false))
        assertEquals(RecordingNotificationUpdate.POST, session.update("B", true, false, false))
    }

    @Test fun initiallyDeferredOrPolicySuppressedCardIsNotTreatedAsDismissed() {
        val session = RecordingNotificationPresentation()
        session.begin("A")
        assertEquals(RecordingNotificationUpdate.WAIT, session.update("A", false, false, false))
        assertEquals(RecordingNotificationUpdate.POST, session.update("A", false, true, false))
        assertEquals(RecordingNotificationUpdate.POST, session.update("A", true, false, false))
        assertEquals(RecordingNotificationUpdate.SKIP, session.update("A", false, false, true))
        assertEquals(RecordingNotificationUpdate.POST, session.update("A", true, false, true))
    }
    @Test fun onlyAnInitiallyBlockedLiveRecordingCanRestoreItsCardOnce() {
        val session = RecordingNotificationPresentation()
        val recording = RecordingNotificationState.Recording(900L)
        val available = RecordingVisibility.AVAILABLE
        session.begin("A")
        assertFalse(session.takeRestoration("A", available, recording))
        for (blocked in listOf(RecordingVisibility.APP_BLOCKED, RecordingVisibility.CHANNEL_BLOCKED)) {
            session.begin("B", initiallyBlocked = true)
            assertFalse(session.takeRestoration("B", blocked, recording))
            assertFalse(session.takeRestoration("B", available, RecordingNotificationState.Starting))
            assertFalse(session.takeRestoration("B", available, RecordingNotificationState.Saving))
            assertFalse(session.takeRestoration("A", available, recording))
            assertTrue(session.takeRestoration("B", available, recording))
            assertFalse(session.takeRestoration("B", available, recording))
        }
    }

    @Test fun dismissalAndCleanupEndRestorationEligibility() {
        val session = RecordingNotificationPresentation()
        val recording = RecordingNotificationState.Recording(900L)
        val available = RecordingVisibility.AVAILABLE
        session.begin("A", initiallyBlocked = true)
        session.dismiss("A")
        assertFalse(session.takeRestoration("A", available, recording))
        session.begin("B", initiallyBlocked = true)
        session.dismiss("A")
        assertTrue(session.takeRestoration("B", available, recording))
        session.begin("C", initiallyBlocked = true)
        session.clear()
        assertFalse(session.takeRestoration("C", available, recording))
    }
}
