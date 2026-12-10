package com.multidevicecontext.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock

internal sealed interface RecordingNotificationState {
    data object Starting : RecordingNotificationState
    data class Recording(val startedAt: Long) : RecordingNotificationState
    data object Saving : RecordingNotificationState
}

internal fun recordingNotificationState(
    itemId: String,
    snapshot: VoiceRuntime.RecordingScreenState,
): RecordingNotificationState? {
    if (snapshot.itemId != itemId || snapshot.failed || snapshot.needsLogin) return null
    if (snapshot.saving) return RecordingNotificationState.Saving
    return snapshot.startedAt?.let { RecordingNotificationState.Recording(it) } ?: RecordingNotificationState.Starting
}

internal fun recordingWhen(startedAt: Long, elapsedNow: Long, wallNow: Long): Long =
    wallNow - (elapsedNow - startedAt).coerceAtLeast(0L)

internal enum class RecordingNotificationUpdate { POST, WAIT, SKIP }

/** A dismissal belongs to one recording, not to the reused Android notification ID. */
internal class RecordingNotificationPresentation {
    var itemId: String? = null
        private set
    private var dismissed = false
    private var restoreAfterEnable = false

    fun begin(itemId: String, initiallyBlocked: Boolean = false) {
        this.itemId = itemId
        dismissed = false
        restoreAfterEnable = initiallyBlocked
    }

    fun dismiss(itemId: String) {
        if (this.itemId == itemId) dismissed = true
    }

    fun clear() { itemId = null }

    fun needsRestoration(itemId: String): Boolean =
        this.itemId == itemId && restoreAfterEnable && !dismissed

    fun takeRestoration(itemId: String, visibility: RecordingVisibility, state: RecordingNotificationState): Boolean {
        if (!needsRestoration(itemId) || visibility != RecordingVisibility.AVAILABLE ||
            state !is RecordingNotificationState.Recording) return false
        restoreAfterEnable = false
        return true
    }

    fun update(itemId: String, posted: Boolean, policySuppressesCard: Boolean, saving: Boolean): RecordingNotificationUpdate =
        when {
            this.itemId != itemId || dismissed -> RecordingNotificationUpdate.SKIP
            posted -> RecordingNotificationUpdate.POST
            saving -> RecordingNotificationUpdate.SKIP
            policySuppressesCard -> RecordingNotificationUpdate.POST
            else -> RecordingNotificationUpdate.WAIT
        }
}

internal object RecordingNotification {
    const val ID = 4081

    fun ensureChannel(context: Context) {
        context.getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(
                RecordingVisibility.CHANNEL_ID,
                context.getString(R.string.voice_recording),
                NotificationManager.IMPORTANCE_LOW,
            ),
        )
    }

    fun dismissal(context: Context, itemId: String): PendingIntent = PendingIntent.getService(
        context, 0, VoiceRecorderService.dismissIntent(context, itemId), PendingIntent.FLAG_IMMUTABLE,
    )

    fun build(context: Context, itemId: String, state: RecordingNotificationState): Notification {
        val open = PendingIntent.getActivity(
            context, 0, Intent(context, VoiceLauncherActivity::class.java), PendingIntent.FLAG_IMMUTABLE,
        )
        val title = when (state) {
            RecordingNotificationState.Starting -> R.string.voice_starting
            is RecordingNotificationState.Recording -> R.string.voice_recording
            RecordingNotificationState.Saving -> R.string.voice_saving
        }
        // The unlocked card is already deliberately neutral, so it is safe to show as-is on the lock screen.
        val builder = Notification.Builder(context, RecordingVisibility.CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_voice_mic)
            .setContentTitle(context.getString(title))
            .setContentIntent(open)
            .setDeleteIntent(dismissal(context, itemId))
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(state is RecordingNotificationState.Recording)
        if (state is RecordingNotificationState.Recording) {
            builder.setWhen(recordingWhen(state.startedAt, SystemClock.elapsedRealtime(), System.currentTimeMillis()))
                .setUsesChronometer(true)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        }
        if (state != RecordingNotificationState.Saving) {
            val stop = PendingIntent.getService(
                context, 0, VoiceRecorderService.stopIntent(context, itemId), PendingIntent.FLAG_IMMUTABLE,
            )
            val action = Notification.Action.Builder(null, context.getString(R.string.voice_stop), stop)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) action.setAuthenticationRequired(false)
            builder.addAction(action.build())
        }
        return builder.build()
    }
}
