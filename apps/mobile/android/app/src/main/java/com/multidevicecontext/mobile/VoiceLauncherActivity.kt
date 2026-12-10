package com.multidevicecontext.mobile

import android.Manifest
import android.animation.ValueAnimator
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.drawable.Icon
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.ScrollView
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
    private lateinit var discard: VoiceRecordingDiscard
    private lateinit var meter: VoiceInputMeter
    private lateinit var status: TextView
    private lateinit var handsFree: CheckBox
    private lateinit var duduHandsFree: CheckBox
    private lateinit var pin: Button
    private lateinit var notificationWarning: TextView
    private lateinit var notifications: Button
    private var unresolvedShortcut = false
    private var finishOnChange = false
    private var awaitingPermission: VoiceRuntime.CapturePermit? = null
    private var permissionAction: VoiceRuntime.CapturePermit? = null
    private var updatingControls = false
    private var operationError: String? = null
    private var resumed = false
    private var meterItemId: String? = null
    private val update = { render() }
    private val updateLevel = { itemId: String, level: Float ->
        if (resumed && itemId == meterItemId) meter.update(level)
    }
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
        meter = VoiceInputMeter(this, status.currentTextColor).apply {
            id = R.id.voice_input_level
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        val density = resources.displayMetrics.density
        content.addView(LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            addView(record, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            addView(meter, LinearLayout.LayoutParams((72 * density).toInt(), (28 * density).toInt()).apply {
                marginStart = (12 * density).toInt()
            })
        })
        val cancel = layoutInflater.inflate(R.layout.voice_record_cancel, content, false) as Button
        discard = VoiceRecordingDiscard(this, cancel) { itemId ->
            if (runtime.cancelFromLauncher(itemId)) operationError = null
            render()
        }
        content.addView(cancel)
        handsFree = handsFreeControl(R.string.voice_hands_free, R.string.voice_grant_before_shortcut,
            VoiceHandsFreeSource.PINNED_SHORTCUT)
        content.addView(handsFree)
        pin = Button(this).apply { setText(R.string.voice_pin_shortcut); setOnClickListener { pinShortcut() } }
        content.addView(pin)
        duduHandsFree = handsFreeControl(R.string.voice_dudu_hands_free, R.string.voice_grant_before_dudu,
            VoiceHandsFreeSource.DUDU_BUTTON)
        content.addView(duduHandsFree)
        notificationWarning = TextView(this).apply {
            setText(R.string.voice_notification_hidden_warning)
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        content.addView(notificationWarning)
        notifications = Button(this).apply { setOnClickListener { openNotificationSettings() } }
        content.addView(notifications)
        content.addView(Button(this).apply {
            setText(R.string.voice_open_mdc)
            setOnClickListener { startActivity(Intent(this@VoiceLauncherActivity, MainActivity::class.java)) }
        })
        setContentView(ScrollView(this).apply {
            isFillViewport = true
            addView(content)
        })
        render()
    }

    override fun onStart() { super.onStart(); runtime.observe(update); render() }
    override fun onStop() {
        runtime.unobserve(update)
        discard.update(null)
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        duduHandsFree.visibility = if (packageManager.checkSignatures(packageName, HardwareVoiceToggleActivity.COMPANION_PACKAGE) ==
            PackageManager.SIGNATURE_MATCH) View.VISIBLE else View.GONE
        render()
    }

    override fun onPause() {
        resumed = false
        RecordingWindowPolicy.clear(window)
        runtime.unobserveLevel(updateLevel)
        meter.update(0f)
        super.onPause()
    }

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

    private fun handsFreeControl(label: Int, permissionMessage: Int, source: VoiceHandsFreeSource) = CheckBox(this).apply {
        setText(label)
        setOnCheckedChangeListener { _, enabled ->
            if (!updatingControls) {
                operationError = if (enabled && !microphoneAllowed()) {
                    getString(permissionMessage)
                } else {
                    runCatching { runtime.enableHandsFree(enabled, source) }
                        .exceptionOrNull()?.let { getString(R.string.voice_open_to_choose) }
                }
                render()
            }
        }
    }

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
            runtime.toggle(this, null, null, handsFreeSource = if (shortcut) VoiceHandsFreeSource.PINNED_SHORTCUT else null,
                permit = permit)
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

    private fun openNotificationSettings() {
        val visibility = RecordingVisibility.read(this)
        if (visibility == RecordingVisibility.AVAILABLE) {
            render()
            return
        }
        for (intent in visibility.settingsIntents(packageName)) {
            try {
                startActivity(intent)
                return
            } catch (_: ActivityNotFoundException) {
                // Older OEM builds may only expose the app details page.
            }
        }
        operationError = getString(R.string.voice_notification_settings_unavailable)
        render()
    }

    private fun renderNotificationSettings() {
        val visibility = RecordingVisibility.read(this)
        val controlsVisibility = if (visibility == RecordingVisibility.AVAILABLE) View.GONE else View.VISIBLE
        notificationWarning.visibility = controlsVisibility
        notifications.visibility = controlsVisibility
        notifications.setText(if (visibility == RecordingVisibility.CHANNEL_BLOCKED)
            R.string.voice_open_channel_notification_settings else R.string.voice_open_app_notification_settings)
    }

    private fun render() {
        RecordingWindowPolicy.apply(window, resumed, runtime.recordingScreenState())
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
            snapshot.optBoolean("discarded") -> getString(R.string.voice_record_note_discarded)
            !runtime.canRecord() -> getString(R.string.voice_open_to_choose)
            pending > 0 -> resources.getQuantityString(R.plurals.voice_waiting_to_sync, pending, pending)
            else -> getString(R.string.voice_ready)
        }
        record.isEnabled = !starting && !saving && (recording || runtime.canRecord())
        record.setText(if (recording) R.string.voice_stop else R.string.voice_record)
        val activeMeter = snapshot.optString("itemId").takeIf { recording && !starting && !saving && it.isNotEmpty() }
        discard.update(activeMeter.takeUnless { pinnedAction })
        if (activeMeter != meterItemId) meter.update(0f)
        meterItemId = activeMeter
        meter.visibility = if (activeMeter == null) View.GONE else View.VISIBLE
        if (resumed && activeMeter != null) runtime.observeLevel(activeMeter, null, null, updateLevel)
        else runtime.unobserveLevel(updateLevel)
        updatingControls = true
        handsFree.isEnabled = runtime.canRecord()
        handsFree.isChecked = runtime.handsFreeEnabled()
        duduHandsFree.isChecked = runtime.handsFreeEnabled(VoiceHandsFreeSource.DUDU_BUTTON)
        duduHandsFree.isEnabled = duduHandsFree.isChecked || runtime.canRecord()
        updatingControls = false
        pin.isEnabled = runtime.handsFreeEnabled() && getSystemService(ShortcutManager::class.java).isRequestPinShortcutSupported
        renderNotificationSettings()
        if (finishOnChange && !starting && !saving) {
            finishOnChange = false
            if (error == null) finish()
        }
    }
}

class VoiceShortcutActivity : VoiceLauncherActivity() {
    override val pinnedAction = true
}

internal class VoiceInputMeter(context: Context, color: Int) : View(context) {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { this.color = color }
    private var level = 0f

    fun update(next: Float) {
        if (level != next) {
            level = next
            invalidate()
        }
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val bars = 9
        val spacing = width.toFloat() / bars
        val barWidth = minOf(spacing * 0.52f, height * 0.16f)
        val center = height * 0.5f
        val reducedMotion = !ValueAnimator.areAnimatorsEnabled()
        for (index in 0 until bars) {
            val fill = (level * bars - index).coerceIn(0f, 1f)
            val barHeight = if (reducedMotion) height * 0.65f else height * (0.40f + 0.55f * fill)
            val left = index * spacing + (spacing - barWidth) * 0.5f
            paint.alpha = (180 + 75 * fill).toInt()
            canvas.drawRoundRect(left, center - barHeight * 0.5f, left + barWidth, center + barHeight * 0.5f,
                barWidth * 0.5f, barWidth * 0.5f, paint)
        }
    }
}
