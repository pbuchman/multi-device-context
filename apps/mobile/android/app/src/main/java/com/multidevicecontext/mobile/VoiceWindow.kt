package com.multidevicecontext.mobile

import android.view.View
import android.widget.Button
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/** Match the active web Stop command without adding a separate accessibility target. */
internal fun Button.showStopState(active: Boolean) {
    if (isActivated == active) return
    isActivated = active
    setCompoundDrawablesRelativeWithIntrinsicBounds(if (active) R.drawable.voice_stop else 0, 0, 0, 0)
}

/** Only the outer scroll view consumes safe drawing insets. Keep all inner panel padding intact. */
internal fun ComponentActivity.fitVoiceWindow(screen: View) {
    enableEdgeToEdge()
    ViewCompat.setOnApplyWindowInsetsListener(screen) { view, window ->
        val safe = window.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
        view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
        window
    }
}
