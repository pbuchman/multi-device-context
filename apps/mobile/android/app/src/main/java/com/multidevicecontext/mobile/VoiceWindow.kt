package com.multidevicecontext.mobile

import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/** Only the outer scroll view consumes safe drawing insets. Keep all inner panel padding intact. */
internal fun ComponentActivity.fitVoiceWindow(screen: View) {
    enableEdgeToEdge()
    ViewCompat.setOnApplyWindowInsetsListener(screen) { view, window ->
        val safe = window.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
        view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
        window
    }
}
