package com.multidevicecontext.mobile

import java.util.UUID
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class VoiceOutboxTest {
    @get:Rule val folder = TemporaryFolder()
    private val owner = VoiceOwner("owner", UUID.randomUUID().toString())
    private val destination = VoiceDestination(UUID.randomUUID().toString(), true)
    private val capture = VoiceCapture(owner, destination, UUID.randomUUID().toString(), 10)

    @Test fun incompleteRecordingIsDiscardedOnRestart() {
        val root = folder.newFolder()
        VoiceOutbox(root) {}.prepare(capture).writeBytes(byteArrayOf(1))
        assertTrue(VoiceOutbox(root) {}.entries(owner).isEmpty())
        assertTrue(root.listFiles()!!.isEmpty())
    }

    @Test fun committedAudioSurvivesRestartAndIsScopedByOwnerAndContext() {
        val root = folder.newFolder()
        val outbox = VoiceOutbox(root) {}
        val audio = byteArrayOf(1, 2, 3, 4)
        outbox.prepare(capture).writeBytes(audio)
        val saved = outbox.commit(capture)
        val restored = VoiceOutbox(root) {}
        assertEquals(listOf(saved), restored.entries(owner))
        assertTrue(restored.entries(owner.copy(uid = "someone-else")).isEmpty())
        assertTrue(restored.entries(owner.copy(deviceId = UUID.randomUUID().toString())).isEmpty())
        assertNull(restored.find(owner, UUID.randomUUID().toString(), capture.itemId))
        assertArrayEquals(byteArrayOf(2, 3), restored.read(saved, 1, 2))
        restored.remove(saved)
        assertTrue(VoiceOutbox(root) {}.entries(owner).isEmpty())
    }

    @Test fun failureStateSurvivesRestartUntilExplicitRetry() {
        val root = folder.newFolder()
        val outbox = VoiceOutbox(root) {}
        outbox.prepare(capture).writeBytes(byteArrayOf(1))
        outbox.updateFailure(outbox.commit(capture), true)
        val restored = VoiceOutbox(root) {}
        assertTrue(restored.entries(owner).single().failed)
        restored.updateFailure(restored.entries(owner).single(), false)
        assertFalse(VoiceOutbox(root) {}.entries(owner).single().failed)
    }
}
