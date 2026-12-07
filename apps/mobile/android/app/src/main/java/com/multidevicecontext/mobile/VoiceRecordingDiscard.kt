package com.multidevicecontext.mobile

import android.widget.Button
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.isVisible

internal class VoiceRecordingDiscard(
    activity: AppCompatActivity,
    private val button: Button,
    onDiscard: (String) -> Unit,
) {
    private var itemId: String? = null
    private var dialog: AlertDialog? = null

    init {
        button.setOnClickListener {
            val target = itemId ?: return@setOnClickListener
            if (dialog != null) return@setOnClickListener
            val confirmation = AlertDialog.Builder(activity)
                .setTitle(R.string.voice_record_note_discard_title)
                .setMessage(R.string.voice_record_note_discard_message)
                .setPositiveButton(R.string.voice_record_note_keep_recording, null)
                .setNegativeButton(R.string.voice_record_note_discard) { _, _ -> onDiscard(target) }
                .create()
            dialog = confirmation
            confirmation.setOnDismissListener { if (dialog === confirmation) dialog = null }
            confirmation.show()
            confirmation.getButton(AlertDialog.BUTTON_NEGATIVE).setTextColor(activity.getColor(R.color.voice_record_indicator))
            confirmation.getButton(AlertDialog.BUTTON_POSITIVE).requestFocus()
        }
    }

    fun update(recordingItemId: String?) {
        if (itemId != recordingItemId) {
            dialog?.dismiss()
            dialog = null
        }
        itemId = recordingItemId
        button.isVisible = recordingItemId != null
    }
}
