package com.multidevicecontext.mobile

import org.junit.Assert.assertEquals
import org.junit.Test

class VoiceLevelTest {
    @Test fun silenceAndOutOfRangePeaksStayNormalized() {
        assertEquals(0f, normalizeVoiceLevel(0), 0f)
        assertEquals(0f, normalizeVoiceLevel(-1), 0f)
        assertEquals(1f, normalizeVoiceLevel(32_767), 0f)
        assertEquals(1f, normalizeVoiceLevel(Int.MAX_VALUE), 0f)
    }

    @Test fun compressionKeepsOrdinarySpeechVisible() {
        assertEquals(0.125f, normalizeVoiceLevel(512), 0.001f)
        assertEquals(0.5f, normalizeVoiceLevel(8_192), 0.001f)
    }
}
