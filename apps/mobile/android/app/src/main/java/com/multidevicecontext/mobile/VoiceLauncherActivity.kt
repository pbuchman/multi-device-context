package com.multidevicecontext.mobile

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat

/** An ordinary app launch only shows controls. The launcher-owned pinned shortcut may request a toggle. */
open class VoiceLauncherActivity : AppCompatActivity() {
    protected open val pinnedAction = false
    private val runtime by lazy { VoiceRuntime.get(this) }
    private lateinit var record: Button
    private lateinit var status: TextView
    private lateinit var handsFree: CheckBox
    private lateinit var pin: Button
    private lateinit var notifications: Button
    private var unresolvedShortcut = false
    private var finishOnChange = false
    private var awaitingPermission: VoiceRuntime.CapturePermit? = null
    private var permissionAction: VoiceRuntime.CapturePermit? = null
    private var updatingControls = false
    private var operationError: String? = null
    private val update = { render() }
    private val microphone = registerForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        val permit = awaitingPermission
        awaitingPermission = null
        if (allowed) {
            permissionAction = permit
            if (hasWindowFocus()) runPermissionAction()
        } else {
            operationError = getString(R.string.voice_microphone_denied)
            VoiceRecorderService.tone(false)
            render()
        }
    }
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { render() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        unresolvedShortcut = pinnedAction && savedInstanceState == null
        val padding = (resources.displayMetrics.density * 24).toInt()
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(padding, padding, padding, padding)
        }
        content.addView(TextView(this).apply {
            setText(R.string.voice_title)
            textSize = 26f
            ViewCompat.setAccessibilityHeading(this, true)
        })
        status = TextView(this).apply {
            textSize = 18f
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
            setPadding(0, padding, 0, padding)
        }
        content.addView(status)
        record = Button(this).apply { setOnClickListener { toggle(false) } }
        content.addView(record)
        handsFree = CheckBox(this).apply {
            setText(R.string.voice_hands_free)
            setOnCheckedChangeListener { _, enabled ->
                if (!updatingControls) {
                    if (enabled && !microphoneAllowed()) {
                        operationError = getString(R.string.voice_grant_before_shortcut)
                        render()
                    } else {
                        operationError = runCatching { runtime.enableHandsFree(enabled) }
                            .exceptionOrNull()?.let { getString(R.string.voice_open_to_choose) }
                        render()
                    }
                }
            }
        }
        content.addView(handsFree)
        pin = Button(this).apply { setText(R.string.voice_pin_shortcut); setOnClickListener { pinShortcut() } }
        content.addView(pin)
        notifications = Button(this).apply {
            setText(R.string.voice_allow_notification)
            setOnClickListener {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
        content.addView(notifications)
        content.addView(Button(this).apply {
            setText(R.string.voice_open_mdc)
            setOnClickListener { startActivity(Intent(this@VoiceLauncherActivity, MainActivity::class.java)) }
        })
        setContentView(content)
        render()
    }

    override fun onStart() { super.onStart(); runtime.observe(update); render() }
    override fun onStop() { runtime.unobserve(update); super.onStop() }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        unresolvedShortcut = pinnedAction
        if (hasWindowFocus()) runPinnedAction()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus) return
        if (permissionAction != null) runPermissionAction()
        runPinnedAction()
    }

    private fun runPermissionAction() {
        val permit = permissionAction ?: return
        permissionAction = null
        toggle(false, permit)
    }

    private fun runPinnedAction() {
        if (!unresolvedShortcut) return
        unresolvedShortcut = false
        if (runtime.handsFreeEnabled() && microphoneAllowed()) toggle(true)
    }

    private fun microphoneAllowed() = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    private fun toggle(shortcut: Boolean, permit: VoiceRuntime.CapturePermit? = null) {
        operationError = null
        try {
            if (permit == null && !runtime.isRecording() && runtime.canRecord() && !microphoneAllowed()) {
                if (!shortcut) {
                    awaitingPermission = runtime.capturePermit(null, null)
                    microphone.launch(Manifest.permission.RECORD_AUDIO)
                }
                return
            }
            finishOnChange = shortcut
            runtime.toggle(this, null, null, fromShortcut = shortcut, permit = permit)
            render()
        } catch (error: VoiceUnavailable) {
            finishOnChange = false
            operationError = error.message
            VoiceRecorderService.tone(false)
            render()
        }
    }

    private fun pinShortcut() {
        val manager = getSystemService(ShortcutManager::class.java)
        if (!runtime.handsFreeEnabled() || !manager.isRequestPinShortcutSupported) return
        val shortcut = ShortcutInfo.Builder(this, "mdc-voice-toggle")
            .setShortLabel(getString(R.string.voice_title))
            .setLongLabel(getString(R.string.voice_toggle_shortcut))
            .setIcon(Icon.createWithResource(this, R.drawable.ic_voice_mic))
            .setIntent(Intent(this, VoiceShortcutActivity::class.java).setAction(Intent.ACTION_VIEW))
            .build()
        if (!runCatching { manager.requestPinShortcut(shortcut, null) }.getOrDefault(false)) {
            operationError = getString(R.string.voice_pin_unavailable)
            render()
        }
    }

    private fun render() {
        val snapshot = runtime.snapshot(null, null, nativeControl = true)
        val recording = snapshot.optBoolean("recording")
        val starting = snapshot.optBoolean("starting")
        val saving = snapshot.optBoolean("saving")
        val pending = snapshot.optJSONArray("pending")?.length() ?: 0
        val error = operationError ?: snapshot.optString("error").takeIf { it.isNotBlank() }
        val notice = snapshot.optString("notice").takeIf { it.isNotBlank() }
        status.text = error ?: notice ?: when {
            starting -> getString(R.string.voice_starting)
            saving -> getString(R.string.voice_saving)
            recording -> getString(R.string.voice_recording)
            !runtime.canRecord() -> getString(R.string.voice_open_to_choose)
            pending > 0 -> resources.getQuantityString(R.plurals.voice_waiting_to_sync, pending, pending)
            else -> getString(R.string.voice_ready)
        }
        record.isEnabled = !starting && !saving && (recording || runtime.canRecord())
        record.setText(if (recording) R.string.voice_stop else R.string.voice_record)
        updatingControls = true
        handsFree.isEnabled = runtime.canRecord()
        handsFree.isChecked = runtime.handsFreeEnabled()
        updatingControls = false
        pin.isEnabled = runtime.handsFreeEnabled() && getSystemService(ShortcutManager::class.java).isRequestPinShortcutSupported
        notifications.visibility = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) View.VISIBLE else View.GONE
        if (finishOnChange && !starting && !saving) {
            finishOnChange = false
            if (error == null) finish()
        }
    }
}

class VoiceShortcutActivity : VoiceLauncherActivity() {
    override val pinnedAction = true
}
