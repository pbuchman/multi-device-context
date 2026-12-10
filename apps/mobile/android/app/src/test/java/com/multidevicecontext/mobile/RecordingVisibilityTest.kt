package com.multidevicecontext.mobile

import org.junit.Assert.assertEquals
import org.junit.Test

class RecordingVisibilityTest {
    @Test fun globalBlockTakesPriorityRegardlessOfTheChannel() {
        for (blocked in listOf(false, true)) {
            assertEquals(RecordingVisibility.APP_BLOCKED, RecordingVisibility.from(false, blocked))
        }
    }

    @Test fun enabledAppDistinguishesBlockedChannelFromAvailableOrNotYetCreatedChannel() {
        assertEquals(RecordingVisibility.CHANNEL_BLOCKED, RecordingVisibility.from(true, true))
        assertEquals(RecordingVisibility.AVAILABLE, RecordingVisibility.from(true, false))
    }
}
