package com.multidevicecontext.mobile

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
}
