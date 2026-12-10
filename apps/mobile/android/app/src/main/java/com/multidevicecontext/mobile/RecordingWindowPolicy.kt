package com.multidevicecontext.mobile

import android.view.Window
import android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
import androidx.annotation.MainThread

/** Owns the screen flag only on the Activity window; recording belongs to the service. */
internal object RecordingWindowPolicy {
    fun shouldKeepScreenOn(resumed: Boolean, state: VoiceRuntime.RecordingScreenState): Boolean =
        resumed && state.itemId != null && state.startedAt != null &&
            !state.saving && !state.needsLogin && !state.failed

    @MainThread
    fun apply(window: Window, resumed: Boolean, state: VoiceRuntime.RecordingScreenState) {
        val keepOn = shouldKeepScreenOn(resumed, state)
        val alreadySet = window.attributes.flags and FLAG_KEEP_SCREEN_ON != 0
        if (keepOn == alreadySet) return
        if (keepOn) window.addFlags(FLAG_KEEP_SCREEN_ON) else clear(window)
    }

    @MainThread
    fun clear(window: Window) {
        window.clearFlags(FLAG_KEEP_SCREEN_ON)
    }
}
