package com.multidevicecontext.mobile

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings

internal enum class RecordingVisibility {
    AVAILABLE,
    APP_BLOCKED,
    CHANNEL_BLOCKED;

    /** Read only Android's notification policy; this never controls the recorder. */
    companion object {
        const val CHANNEL_ID = "voice-recording"

        fun read(context: Context): RecordingVisibility {
            val manager = context.getSystemService(NotificationManager::class.java)
            val channel = manager.getNotificationChannel(CHANNEL_ID)
            return from(manager.areNotificationsEnabled(), channel?.importance == NotificationManager.IMPORTANCE_NONE)
        }

        fun from(appEnabled: Boolean, channelBlocked: Boolean): RecordingVisibility = when {
            !appEnabled -> APP_BLOCKED
            channelBlocked -> CHANNEL_BLOCKED
            else -> AVAILABLE
        }
    }

    /** Settings only: never repeatedly show the Android notification permission prompt. */
    fun settingsIntents(packageName: String): List<Intent> {
        val app = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
        val details = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null))
        return when (this) {
            AVAILABLE -> emptyList()
            APP_BLOCKED -> listOf(app, details)
            CHANNEL_BLOCKED -> listOf(
                Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                    .putExtra(Settings.EXTRA_CHANNEL_ID, CHANNEL_ID),
                app,
                details,
            )
        }
    }
}
