package com.multidevicecontext.mobile

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import android.view.View
import android.widget.Button
import android.widget.Chronometer
import android.widget.FrameLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider

private const val SAVED_CHAT_COUNTDOWN_MS = 3_000L

internal class VoiceRecordRequest : ViewModel() {
    var pendingStart = false
    var hardwareRequestAt: Long? = null
    var pendingPermission: VoiceRuntime.NewChatPermit? = null
    var grantedPermission: VoiceRuntime.NewChatPermit? = null
    var itemId: String? = null
    var error: Int? = null
    var savedTimeLeft = SAVED_CHAT_COUNTDOWN_MS
}

/** Shared recording screen. The ordinary launcher shortcut records into a new chat. */
open class VoiceRecordActivity : AppCompatActivity() {
    internal val runtime by lazy { VoiceRuntime.get(this) }
    internal val request by lazy { ViewModelProvider(this)[VoiceRecordRequest::class.java] }
    private lateinit var screen: ScrollView
    private lateinit var recordContent: View
    private lateinit var savedContent: View
    private lateinit var savedCountdown: TextView
    private lateinit var savedProgress: ProgressBar
    private lateinit var title: TextView
    private lateinit var indicator: View
    private lateinit var status: TextView
    private lateinit var duration: Chronometer
    private lateinit var meterFrame: FrameLayout
    private lateinit var meter: VoiceInputMeter
    private lateinit var notificationWarning: TextView
    private lateinit var notificationSettings: Button
    private lateinit var action: Button
    private lateinit var discard: VoiceRecordingDiscard
    private var resumed = false
    private var meterItemId: String? = null
    private var countdownEndsAt: Long? = null
    private val countdown = Runnable { updateCountdown() }
    private val cancelSavedChat = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            pauseCountdown()
            finish()
        }
    }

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
        WindowCompat.enableEdgeToEdge(window)
        val night = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = !night
            isAppearanceLightNavigationBars = !night
        }
        setContentView(R.layout.activity_voice_record)
        screen = findViewById(R.id.record_screen)
        ViewCompat.setOnApplyWindowInsetsListener(screen) { view, window ->
            val safe = window.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            window
        }
        title = findViewById(R.id.record_title)
        ViewCompat.setAccessibilityHeading(title, true)
        ViewCompat.setAccessibilityHeading(findViewById(R.id.saved_note_title), true)
        recordContent = findViewById(R.id.record_content)
        savedContent = findViewById(R.id.saved_note_content)
        ViewCompat.setAccessibilityPaneTitle(savedContent, getString(R.string.voice_record_note_saved))
        savedCountdown = findViewById(R.id.saved_note_countdown)
        savedProgress = findViewById(R.id.saved_note_progress)
        savedProgress.max = SAVED_CHAT_COUNTDOWN_MS.toInt()
        findViewById<Button>(R.id.saved_note_open).setOnClickListener { openSavedChat() }
        onBackPressedDispatcher.addCallback(this, cancelSavedChat)
        indicator = findViewById(R.id.record_indicator)
        status = findViewById(R.id.record_status)
        duration = findViewById(R.id.record_duration)
        meterFrame = findViewById(R.id.record_meter)
        meter = VoiceInputMeter(this, getColor(R.color.voice_record_level)).apply { id = R.id.voice_input_level }
        meterFrame.addView(meter, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        action = findViewById(R.id.record_action)
        notificationWarning = findViewById(R.id.record_notification_warning)
        notificationSettings = findViewById<Button>(R.id.record_notification_settings).apply {
            setOnClickListener {
                val visibility = RecordingVisibility.read(this@VoiceRecordActivity)
                if (visibility == RecordingVisibility.AVAILABLE) render()
                else if (!visibility.openSettings(this@VoiceRecordActivity)) {
                    android.widget.Toast.makeText(this@VoiceRecordActivity,
                        R.string.voice_notification_settings_unavailable, android.widget.Toast.LENGTH_LONG).show()
                }
            }
        }
        discard = VoiceRecordingDiscard(this, findViewById(R.id.record_cancel)) { itemId ->
            runtime.cancelFromLauncher(itemId)
            render()
        }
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
        discard.update(null)
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        VoiceRecorderService.refreshNotificationVisibility()
        startWhenFocused()
        render()
    }

    override fun onPause() {
        resumed = false
        RecordingWindowPolicy.clear(window)
        pauseCountdown()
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
        } else {
            pauseCountdown()
        }
    }

    internal open fun acceptShortcut(intent: Intent) {
        if (intent.action == "com.multidevicecontext.mobile.voice.RECORD_NOTE_NEW" && request.pendingPermission == null) {
            pauseCountdown()
            request.itemId = null
            request.savedTimeLeft = SAVED_CHAT_COUNTDOWN_MS
            request.pendingStart = true
        }
    }

    private fun microphoneAllowed() =
        ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    private fun startWhenFocused() {
        if (resumed && hasWindowFocus() && !isFinishing) handleFocusedRequest()
    }

    internal open fun handleFocusedRequest() {
        if (!request.pendingStart && request.grantedPermission == null) return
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
        if (isFinishing) return
        val state = runtime.recordingScreenState()
        RecordingWindowPolicy.apply(window, resumed, state)
        if (finishIfComplete(state)) return
        val itemId = state.itemId
        if (itemId != null && itemId != request.itemId) {
            pauseCountdown()
            request.itemId = itemId
            request.savedTimeLeft = SAVED_CHAT_COUNTDOWN_MS
        }
        val startedAt = state.startedAt
        val recording = startedAt != null && !state.saving
        discard.update(itemId.takeIf { recording })
        val waiting = request.pendingStart || request.pendingPermission != null || request.grantedPermission != null
        val saved = !state.needsLogin && !waiting && request.itemId != null && request.itemId == state.lastSavedItemId
        if (savedContent.isVisible != saved) {
            screen.setBackgroundColor(getColor(if (saved) R.color.voice_saved_background else R.color.voice_record_background))
            recordContent.isVisible = !saved
            savedContent.isVisible = saved
            screen.scrollTo(0, 0)
            cancelSavedChat.isEnabled = saved
        }
        if (saved) {
            duration.stop()
            meterItemId = null
            runtime.unobserveLevel(updateLevel)
            if (openChatImmediately) openSavedChat()
            else if (countdownEndsAt == null) startCountdown()
            return
        }
        pauseCountdown()
        val titleText = if (recording) R.string.voice_record_note_recording else R.string.voice_record_note_title
        if (title.text != getText(titleText)) title.setText(titleText)
        val error = request.error
        val statusText = when {
            state.needsLogin -> R.string.voice_record_note_sign_in
            state.saving -> R.string.voice_record_note_saving
            recording -> 0
            itemId != null || waiting -> R.string.voice_record_note_starting
            state.lastDiscardedItemId != null && request.itemId == state.lastDiscardedItemId -> R.string.voice_record_note_discarded
            error == R.string.voice_record_note_microphone && microphoneAllowed() -> 0
            error != null -> error
            request.itemId != null && state.failed -> R.string.voice_record_note_failed
            else -> 0
        }
        status.isVisible = statusText != 0
        if (statusText != 0 && status.text != getText(statusText)) status.setText(statusText)
        indicator.isVisible = recording
        val visibility = if (recording) RecordingVisibility.read(this) else RecordingVisibility.AVAILABLE
        val notificationsHidden = visibility != RecordingVisibility.AVAILABLE
        notificationWarning.isVisible = notificationsHidden
        notificationSettings.isVisible = notificationsHidden
        notificationSettings.setText(visibility.buttonText)

        duration.isVisible = startedAt != null
        if (startedAt != null && duration.base != startedAt) duration.base = startedAt
        if (resumed && recording) duration.start() else duration.stop()

        val meterId = itemId.takeIf { recording }
        if (meterId != meterItemId) meter.update(0f)
        meterItemId = meterId
        meterFrame.isVisible = meterId != null
        if (resumed && meterId != null) runtime.observeLevel(meterId, null, null, updateLevel)
        else runtime.unobserveLevel(updateLevel)

        when {
            state.needsLogin -> showAction(R.string.voice_open_mdc) {
                startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                finish()
            }
            recording && itemId != null -> showAction(R.string.voice_record_note_stop) { runtime.requestStop(itemId) }
            itemId != null || waiting -> action.isVisible = false
            error == R.string.voice_record_note_microphone && !microphoneAllowed() &&
                !shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO) -> showAction(R.string.voice_record_note_settings) {
                    startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
                }
            else -> showAction(R.string.voice_record_note_shortcut) {
                request.itemId = null
                request.pendingStart = true
                startWhenFocused()
                render()
            }
        }
    }

    internal open fun finishIfComplete(state: VoiceRuntime.RecordingScreenState) = false
    internal open val openChatImmediately = false

    private fun startCountdown() {
        if (resumed && hasWindowFocus() && !isFinishing) {
            countdownEndsAt = SystemClock.elapsedRealtime() + request.savedTimeLeft
        }
        updateCountdown()
    }

    private fun updateCountdown() {
        val deadline = countdownEndsAt
        val remaining = deadline?.let { (it - SystemClock.elapsedRealtime()).coerceAtLeast(0L) } ?: request.savedTimeLeft
        if (remaining == 0L && deadline != null) {
            openSavedChat()
            return
        }
        val seconds = ((remaining + 999) / 1000).toInt().coerceAtLeast(1)
        val label = getString(R.string.voice_record_note_countdown, seconds)
        if (savedCountdown.text != label) savedCountdown.text = label
        savedProgress.progress = remaining.toInt()
        if (deadline != null) savedProgress.postDelayed(countdown, minOf(remaining, 32L))
    }

    private fun pauseCountdown() {
        savedProgress.removeCallbacks(countdown)
        countdownEndsAt?.let { request.savedTimeLeft = (it - SystemClock.elapsedRealtime()).coerceAtLeast(0L) }
        countdownEndsAt = null
    }

    private fun openSavedChat() {
        if (!resumed || !hasWindowFocus() || isFinishing || !savedContent.isVisible) return
        val itemId = request.itemId ?: return
        pauseCountdown()
        val token = runtime.stageSavedChat(itemId) ?: return
        val chat = Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            .putExtra(MainActivity.SAVED_CHAT_TOKEN, token)
        startActivity(chat)
        finish()
    }

    private fun showAction(label: Int, click: () -> Unit) {
        action.setText(label)
        action.setOnClickListener { click() }
        action.isVisible = true
    }
}
