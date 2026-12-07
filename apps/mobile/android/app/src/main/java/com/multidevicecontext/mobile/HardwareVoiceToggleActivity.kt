package com.multidevicecontext.mobile

import android.Manifest
import android.app.KeyguardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.os.SystemClock
import android.widget.Toast

/** APP1 toggles the selected chat's recording in a dedicated task on the head unit. */
class HardwareVoiceToggleActivity : VoiceRecordActivity() {
    override val openChatImmediately = true

    companion object {
        internal const val COMPANION_PACKAGE = "com.multidevicecontext.mobile.voicetoggle"
        internal const val ACTION_TOGGLE = "com.multidevicecontext.mobile.action.TOGGLE_VOICE"
        internal const val EXTRA_LAUNCHED_AT = "com.multidevicecontext.mobile.extra.LAUNCHED_AT"
        private const val REQUEST_LIFETIME_MS = 5_000L
        private var lastHandledAt = -1L
    }

    override fun acceptShortcut(intent: Intent) {
        val issuedAt = intent.getLongExtra(EXTRA_LAUNCHED_AT, -1)
        if (intent.action == ACTION_TOGGLE && issuedAt > lastHandledAt) {
            request.hardwareRequestAt = issuedAt
        }
    }

    override fun handleFocusedRequest() {
        val issuedAt = request.hardwareRequestAt ?: return
        request.hardwareRequestAt = null
        val now = SystemClock.elapsedRealtime()
        val source = VoiceHandsFreeSource.DUDU_BUTTON
        if (issuedAt <= lastHandledAt || issuedAt !in (now - REQUEST_LIFETIME_MS)..now ||
            getSystemService(KeyguardManager::class.java).isKeyguardLocked ||
            checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED ||
            !runtime.handsFreeEnabled(source)) return

        lastHandledAt = issuedAt
        try {
            runtime.toggle(this, null, null, handsFreeSource = source)?.let { request.itemId = it }
        } catch (_: VoiceUnavailable) {
            VoiceRecorderService.tone(false)
            request.error = R.string.voice_record_note_failed
        }
    }

    override fun finishIfComplete(state: VoiceRuntime.RecordingScreenState): Boolean {
        // Wait for the focused window before accepting a new hardware press.
        if (request.hardwareRequestAt != null) return true
        val itemId = request.itemId
        if (itemId != null && itemId == state.itemId) return false
        if (itemId != null && itemId == state.lastSavedItemId && !state.needsLogin) return false

        val message = when {
            itemId != null && state.failed -> R.string.voice_record_note_failed
            else -> request.error
        }
        if (message != null) Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
        finishAndRemoveTask()
        return true
    }
}
