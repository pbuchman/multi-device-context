package com.multidevicecontext.mobile

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.view.View
import android.widget.Button
import android.widget.Chronometer
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider

internal class VoiceRecordRequest : ViewModel() {
    var pendingStart = false
    var pendingPermission: VoiceRuntime.NewChatPermit? = null
    var grantedPermission: VoiceRuntime.NewChatPermit? = null
    var itemId: String? = null
    var error: Int? = null
}

/** A foreground-only launcher entry point for recording one voice note in a new chat. */
class VoiceRecordActivity : AppCompatActivity() {
    private val runtime by lazy { VoiceRuntime.get(this) }
    private val request by lazy { ViewModelProvider(this)[VoiceRecordRequest::class.java] }
    private lateinit var indicator: View
    private lateinit var status: TextView
    private lateinit var duration: Chronometer
    private lateinit var meterFrame: FrameLayout
    private lateinit var meter: VoiceInputMeter
    private lateinit var action: Button
    private var defaultActionTint: ColorStateList? = null
    private lateinit var defaultActionText: ColorStateList
    private var resumed = false
    private var meterItemId: String? = null

    private val update = { render() }
    private val updateLevel = { itemId: String, level: Float ->
        if (resumed && itemId == meterItemId) meter.update(level)
    }
    private val microphone = registerForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        val permit = request.pendingPermission
        request.pendingPermission = null
        if (permit != null) {
            if (allowed) request.grantedPermission = permit
            else request.error = R.string.voice_record_note_microphone
        }
        startWhenFocused()
        render()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val night = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = !night
            isAppearanceLightNavigationBars = !night
        }
        setContentView(R.layout.activity_voice_record)
        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.record_screen)) { view, window ->
            val safe = window.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            window
        }
        ViewCompat.setAccessibilityHeading(findViewById(R.id.record_title), true)
        indicator = findViewById(R.id.record_indicator)
        status = findViewById(R.id.record_status)
        duration = findViewById(R.id.record_duration)
        meterFrame = findViewById(R.id.record_meter)
        meter = VoiceInputMeter(this, status.currentTextColor).apply { id = R.id.voice_input_level }
        meterFrame.addView(meter, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        action = findViewById(R.id.record_action)
        defaultActionTint = action.backgroundTintList
        defaultActionText = action.textColors
        if (savedInstanceState == null) acceptShortcut(intent)
        render()
    }

    override fun onStart() {
        super.onStart()
        runtime.observe(update)
        render()
    }

    override fun onStop() {
        runtime.unobserve(update)
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        startWhenFocused()
        render()
    }

    override fun onPause() {
        resumed = false
        duration.stop()
        runtime.unobserveLevel(updateLevel)
        meter.update(0f)
        super.onPause()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        acceptShortcut(intent)
        startWhenFocused()
        render()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            startWhenFocused()
            render()
        }
    }

    private fun acceptShortcut(intent: Intent) {
        if (intent.action == "com.multidevicecontext.mobile.voice.RECORD_NOTE_NEW" && request.pendingPermission == null) {
            request.pendingStart = true
        }
    }

    private fun microphoneAllowed() =
        ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    private fun startWhenFocused() {
        if (!resumed || !hasWindowFocus() || (!request.pendingStart && request.grantedPermission == null)) return
        val granted = request.grantedPermission
        request.pendingStart = false
        request.grantedPermission = null
        request.error = null
        if (runtime.recordingScreenState().itemId != null) return

        try {
            val permit = granted ?: runtime.newChatPermit()
            if (microphoneAllowed()) {
                runtime.startNewChat(this, permit)
            } else {
                request.pendingPermission = permit
                microphone.launch(Manifest.permission.RECORD_AUDIO)
            }
        } catch (_: VoiceUnavailable) {
            request.error = R.string.voice_record_note_failed
        }
    }

    private fun render() {
        val state = runtime.recordingScreenState()
        val itemId = state.itemId
        if (itemId != null) request.itemId = itemId
        val startedAt = state.startedAt
        val recording = startedAt != null && !state.saving
        val saved = request.itemId != null && request.itemId == state.lastSavedItemId
        val waiting = request.pendingStart || request.pendingPermission != null || request.grantedPermission != null
        val error = request.error
        val statusText = when {
            state.needsLogin -> R.string.voice_record_note_sign_in
            state.saving -> R.string.voice_record_note_saving
            recording -> R.string.voice_record_note_recording
            itemId != null || waiting -> R.string.voice_record_note_starting
            saved -> R.string.voice_record_note_saved
            error == R.string.voice_record_note_microphone && microphoneAllowed() -> 0
            error != null -> error
            request.itemId != null && state.failed -> R.string.voice_record_note_failed
            else -> 0
        }
        status.isVisible = statusText != 0
        if (statusText != 0 && status.text != getText(statusText)) status.setText(statusText)
        indicator.isVisible = recording

        duration.isVisible = startedAt != null
        if (startedAt != null && duration.base != startedAt) duration.base = startedAt
        if (resumed && recording) duration.start() else duration.stop()

        val meterId = itemId.takeIf { recording }
        if (meterId != meterItemId) meter.update(0f)
        meterItemId = meterId
        meterFrame.isVisible = meterId != null
        if (resumed && meterId != null) runtime.observeLevel(meterId, null, null, updateLevel)
        else runtime.unobserveLevel(updateLevel)

        action.backgroundTintList = if (recording) ColorStateList.valueOf(getColor(R.color.voice_record_button)) else defaultActionTint
        action.setTextColor(if (recording) ColorStateList.valueOf(getColor(android.R.color.white)) else defaultActionText)
        when {
            state.needsLogin -> showAction(R.string.voice_open_mdc) {
                startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                finish()
            }
            recording && itemId != null -> showAction(R.string.voice_record_note_stop) { runtime.requestStop(itemId) }
            itemId != null || waiting -> action.isVisible = false
            saved -> showAction(R.string.voice_record_note_done) { finish() }
            error == R.string.voice_record_note_microphone && !microphoneAllowed() &&
                !shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO) -> showAction(R.string.voice_record_note_settings) {
                    startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
                }
            else -> showAction(R.string.voice_record_note_shortcut) {
                request.pendingStart = true
                startWhenFocused()
                render()
            }
        }
    }

    private fun showAction(label: Int, click: () -> Unit) {
        action.setText(label)
        action.setOnClickListener { click() }
        action.isVisible = true
    }
}
