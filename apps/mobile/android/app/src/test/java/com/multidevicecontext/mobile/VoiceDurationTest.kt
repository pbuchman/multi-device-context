package com.multidevicecontext.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class VoiceDurationTest {
    @Test fun prefersEncodedDurationEvenWhenTheElapsedCaptureTimeDiffers() {
        assertEquals(1_025, resolveVoiceDurationMs(encodedMs = 1_025, startedAt = 50_000, stoppedAt = 51_310))
    }

    @Test fun usesOnlyPositiveElapsedCaptureTimeFromASuccessfulStop() {
        assertEquals(1_310, resolveVoiceDurationMs(encodedMs = null, startedAt = 50_000, stoppedAt = 51_310))
        assertEquals(301_310, resolveVoiceDurationMs(encodedMs = null, startedAt = 50_000, stoppedAt = 351_310))
        assertEquals(7_200_000, resolveVoiceDurationMs(encodedMs = null, startedAt = 50_000, stoppedAt = 7_251_310))
        assertNull(resolveVoiceDurationMs(encodedMs = null, startedAt = 50_000, stoppedAt = 50_000))
        assertNull(resolveVoiceDurationMs(encodedMs = null, startedAt = null, stoppedAt = 51_310))
        assertNull(resolveVoiceDurationMs(encodedMs = null, startedAt = 50_000, stoppedAt = null))
    }
}
