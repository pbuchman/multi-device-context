package com.multidevicecontext.mobile

import org.junit.Assert.assertEquals
import org.junit.Test

class RecordingWindowPolicyTest {
    private val active = VoiceRuntime.RecordingScreenState(
        itemId = "synthetic-item", startedAt = 1L, saving = false, needsLogin = false,
        lastSavedItemId = null, lastDiscardedItemId = null, failed = false,
    )

    @Test fun onlyAResumedWindowWithAnAuthorizedActiveRecordingStaysAwake() {
        val states = mapOf(
            "active" to active,
            "idle" to active.copy(itemId = null, startedAt = null),
            "starting" to active.copy(startedAt = null),
            "no item" to active.copy(itemId = null),
            "saving" to active.copy(saving = true),
            "permission lost" to active.copy(needsLogin = true),
            "failed" to active.copy(failed = true),
            "previously saved" to active.copy(itemId = null, startedAt = null, lastSavedItemId = "synthetic-item"),
            "discarded" to active.copy(itemId = null, startedAt = null, lastDiscardedItemId = "synthetic-item"),
        )

        for ((label, state) in states) {
            for (resumed in listOf(false, true)) {
                assertEquals(
                    "$label (resumed=$resumed)", resumed && label == "active",
                    RecordingWindowPolicy.shouldKeepScreenOn(resumed, state),
                )
            }
        }
    }
}
