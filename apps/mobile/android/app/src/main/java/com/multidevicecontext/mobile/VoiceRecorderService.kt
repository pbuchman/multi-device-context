package com.multidevicecontext.mobile

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.media.MediaMetadataRetriever
import android.media.MediaRecorder
import android.media.ToneGenerator
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import kotlin.math.sqrt

private const val MAX_DURATION_MS = 2 * 60 * 60 * 1000

internal fun normalizeVoiceLevel(peak: Int): Float =
    sqrt(peak.coerceIn(0, Short.MAX_VALUE.toInt()) / Short.MAX_VALUE.toFloat())

internal fun resolveVoiceDurationMs(encodedMs: Int?, startedAt: Long?, stoppedAt: Long?): Int? {
    if (encodedMs != null) return encodedMs
    if (startedAt == null || stoppedAt == null) return null
    return (stoppedAt - startedAt).takeIf { it > 0 }?.coerceAtMost(MAX_DURATION_MS.toLong())?.toInt()
}

internal class VoiceRecorderService : Service() {
    companion object {
        private const val START = "com.multidevicecontext.mobile.voice.START"
        private const val STOP = "com.multidevicecontext.mobile.voice.STOP"
        private const val DISMISS = "com.multidevicecontext.mobile.voice.DISMISS"
        private const val ITEM = "itemId"
        private const val LEVEL_INTERVAL_MS = 83L
        private const val CARD_VISIBILITY_RETRY_MS = 100L
        private const val CARD_VISIBILITY_MAX_RETRIES = 20
        @Volatile private var running: VoiceRecorderService? = null

        fun startIntent(context: Context, itemId: String) =
            Intent(context, VoiceRecorderService::class.java).setAction(START).putExtra(ITEM, itemId)

        fun stopIntent(context: Context, itemId: String) =
            Intent(context, VoiceRecorderService::class.java).setAction(STOP).setData(Uri.parse("mdc-recording:$itemId")).putExtra(ITEM, itemId)

        fun dismissIntent(context: Context, itemId: String) = Intent(context, VoiceRecorderService::class.java)
            .setAction(DISMISS).setData(Uri.fromParts("mdc-recording-dismissal", itemId, null)).putExtra(ITEM, itemId)

        fun stop(itemId: String) {
            running?.let { service -> service.operations.post { service.finish(itemId, true) } }
        }

        fun refreshNotificationVisibility() {
            running?.let { service ->
                service.main.post {
                    val itemId = service.presentation.itemId ?: return@post
                    if (service.presentation.needsRestoration(itemId)) {
                        service.updateCard(itemId, retriesLeft = 0, restoringOnly = true)
                    }
                }
            }
        }

        fun refreshLevelSampling() {
            running?.let { service -> service.operations.post { service.refreshLevelSamplingOnWorker() } }
        }

        fun abort(context: Context, itemId: String) {
            running?.takeIf { it.applicationContext == context.applicationContext }?.let { service ->
                service.operations.post { service.finish(itemId, false) }
            }
        }

        fun tone(success: Boolean, starting: Boolean = false) {
            val generator = runCatching { ToneGenerator(AudioManager.STREAM_MUSIC, 55) }.getOrNull() ?: return
            val tone = when {
                !success -> ToneGenerator.TONE_PROP_NACK
                starting -> ToneGenerator.TONE_PROP_BEEP
                else -> ToneGenerator.TONE_PROP_ACK
            }
            runCatching { generator.startTone(tone, 160) }
            Handler(Looper.getMainLooper()).postDelayed({ generator.release() }, 350)
        }
    }

    private val runtime by lazy { VoiceRuntime.get(this) }
    private val main = Handler(Looper.getMainLooper())
    private val worker = HandlerThread("MdcVoiceRecorder")
    private lateinit var operations: Handler
    private var recorder: MediaRecorder? = null
    @Volatile private var recording: VoiceCapture? = null
    private var stagedAudio: String? = null
    // Publication and foreground ownership are confined to the main looper.
    private val notifications by lazy { getSystemService(NotificationManager::class.java) }
    private var latestStartId = 0
    private val presentation = RecordingNotificationPresentation()
    private val sampleLevel = object : Runnable {
        override fun run() {
            val current = recording ?: return
            val media = recorder ?: return
            val observers = runtime.levelObservers(current)
            if (observers.isEmpty()) return
            val peak = runCatching { media.maxAmplitude }.getOrNull() ?: return
            val level = normalizeVoiceLevel(peak)
            main.post {
                if (running === this@VoiceRecorderService && recording === current) runtime.deliverLevel(current, observers, level)
            }
            operations.postDelayed(this, LEVEL_INTERVAL_MS)
        }
    }

    private fun refreshLevelSamplingOnWorker() {
        operations.removeCallbacks(sampleLevel)
        val current = recording ?: return
        val media = recorder ?: return
        if (runtime.levelObservers(current).isEmpty()) return
        // The first read clears peaks accumulated while no meter was visible.
        if (runCatching { media.maxAmplitude }.isSuccess) operations.postDelayed(sampleLevel, LEVEL_INTERVAL_MS)
    }

    override fun onCreate() {
        super.onCreate()
        worker.start()
        operations = Handler(worker.looper)
        running = this
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        latestStartId = startId
        val itemId = intent?.getStringExtra(ITEM)
        if (itemId == null) {
            if (presentation.itemId == null) stopSelf(startId)
            return START_NOT_STICKY
        }
        if (intent.action == DISMISS) {
            presentation.dismiss(itemId)
            if (presentation.itemId == null) stopSelf(startId)
            return START_NOT_STICKY
        }
        if (intent.action == STOP) {
            if (runtime.beginSaving(itemId)) {
                operations.post { finish(itemId, true) }
            } else if (presentation.itemId == null) {
                stopSelf(startId)
            }
            return START_NOT_STICKY
        }
        val capture = runtime.active(itemId)
        if (capture == null || intent.action != START) {
            if (presentation.itemId == null) stopSelf(startId)
            return START_NOT_STICKY
        }
        if (presentation.itemId == itemId) return START_NOT_STICKY
        try {
            RecordingNotification.ensureChannel(this)
            val initiallyBlocked = recordingVisibility() != RecordingVisibility.AVAILABLE
            ServiceCompat.startForeground(
                this,
                RecordingNotification.ID,
                RecordingNotification.build(this, itemId, RecordingNotificationState.Starting),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
            )
            presentation.begin(itemId, initiallyBlocked)
            operations.post { begin(capture) }
        } catch (_: RuntimeException) {
            runtime.fail(itemId, "Allow microphone access to record.")
            tone(false)
            if (presentation.itemId == null) stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    private fun begin(capture: VoiceCapture) {
        if (runtime.active(capture.itemId) != capture) {
            removeForegroundFor(capture.itemId)
            return
        }
        recording = capture
        try {
            check(ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
            // Construct on the recorder looper so encoder callbacks are ordered with start and stop.
            @Suppress("DEPRECATION")
            val media = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) MediaRecorder(this) else MediaRecorder()
            recorder = media
            media.setAudioSource(MediaRecorder.AudioSource.MIC)
            media.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            media.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            media.setAudioChannels(1)
            media.setAudioEncodingBitRate(64_000)
            val path = runtime.prepareAudio(capture).absolutePath
            stagedAudio = path
            media.setOutputFile(path)
            media.setMaxFileSize(NativePolicy.MAX_FILE)
            media.setMaxDuration(MAX_DURATION_MS)
            media.setOnErrorListener { _, _, _ -> finish(capture.itemId, false, failure = true) }
            media.setOnInfoListener { _, info, _ ->
                when (info) {
                    MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_APPROACHING,
                    MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED ->
                        finish(capture.itemId, true, limitReason = R.string.voice_saved_size)
                    MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED ->
                        finish(capture.itemId, true, limitReason = R.string.voice_saved_duration)
                }
            }
            media.prepare()
            if (runtime.active(capture.itemId) != capture) {
                finish(capture.itemId, false)
                return
            }
            media.start()
            runtime.began(capture.itemId)
            publishStateFor(capture.itemId)
            tone(true, starting = true)
        } catch (_: Exception) {
            finish(capture.itemId, false, failure = true)
        }
    }

    private fun finish(itemId: String, save: Boolean, failure: Boolean = false, limitReason: Int? = null) {
        val capture = recording?.takeIf { it.itemId == itemId } ?: return
        val shouldSave = save && runtime.beginSaving(itemId)
        if (shouldSave) publishStateFor(itemId)
        recording = null
        operations.removeCallbacks(sampleLevel)
        val media = recorder
        recorder = null
        val path = stagedAudio
        stagedAudio = null
        val stoppingAt = SystemClock.elapsedRealtime()
        val stopped = shouldSave && media != null && runCatching { media.stop() }.isSuccess
        runCatching { media?.release() }
        val current = runtime.active(itemId) == capture
        // Android may already have finalized the container by the time it reports an encoder limit.
        val durationMs = path?.takeIf { current && (stopped || limitReason != null) }?.let(::encodedDurationMs)
        if (current && (stopped || durationMs != null)) {
            tone(runtime.save(capture, durationMs, stoppingAt.takeIf { stopped }, limitReason?.let(::getString)))
        } else {
            runtime.discardAudio(capture)
            if (current && (save || failure)) {
                runtime.fail(itemId, if (save) "Could not save the recording. Try again." else "Could not use the microphone. Try again.")
                tone(false)
            }
        }
        removeForegroundFor(itemId)
    }

    private fun encodedDurationMs(path: String): Int? = runCatching {
        val metadata = MediaMetadataRetriever()
        try {
            metadata.setDataSource(path)
            if (metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO) != "yes") return null
            metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toIntOrNull()?.takeIf { it > 0 }
        } finally { metadata.release() }
    }.getOrNull()

    private fun publishStateFor(itemId: String) = main.post {
        updateCard(itemId, CARD_VISIBILITY_MAX_RETRIES)
    }

    private fun recordingVisibility(): RecordingVisibility =
        runCatching { RecordingVisibility.read(this) }.getOrDefault(RecordingVisibility.AVAILABLE)

    private fun updateCard(itemId: String, retriesLeft: Int, restoringOnly: Boolean = false) {
        if (running !== this || presentation.itemId != itemId) return
        val state = recordingNotificationState(itemId, runtime.recordingScreenState()) ?: return
        val saving = state == RecordingNotificationState.Saving
        val visibility = recordingVisibility()
        val restore = presentation.takeRestoration(itemId, visibility, state)
        if (restoringOnly && !restore) return
        runCatching {
            val dismiss = RecordingNotification.dismissal(this, itemId)
            val posted = notifications.activeNotifications.firstOrNull {
                it.id == RecordingNotification.ID && it.notification.deleteIntent == dismiss
            }?.notification
            if (state is RecordingNotificationState.Recording &&
                posted?.extras?.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER) == true
            ) return@runCatching
            if (restore) {
                // Android drops enqueues while blocked; enabling does not replay them.
                notifications.notify(RecordingNotification.ID, RecordingNotification.build(this, itemId, state))
                return@runCatching
            }
            // Android 14+ can remove the initial card before its delete intent arrives here.
            // If it is allowed to be shown but not currently present, wait for the OS to post
            // the initial card; do not re-post a missing card. Only poll briefly, never notify in a loop.
            val policySuppressesCard = !saving && (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE ||
                visibility != RecordingVisibility.AVAILABLE)
            when (presentation.update(itemId, posted != null, policySuppressesCard, saving)) {
                RecordingNotificationUpdate.POST ->
                    notifications.notify(RecordingNotification.ID, RecordingNotification.build(this, itemId, state))
                RecordingNotificationUpdate.WAIT -> {
                    if (retriesLeft > 0) {
                        main.postDelayed({ updateCard(itemId, retriesLeft - 1) }, CARD_VISIBILITY_RETRY_MS)
                    }
                    Unit
                }
                RecordingNotificationUpdate.SKIP -> Unit
            }
        }
    }

    private fun removeForegroundFor(itemId: String) {
        main.post {
            if (running !== this || presentation.itemId != itemId) return@post
            presentation.clear()
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf(latestStartId)
        }
    }

    override fun onDestroy() {
        if (running === this) running = null
        operations.post {
            recording?.let { finish(it.itemId, false, failure = true) }
            worker.quitSafely()
        }
        super.onDestroy()
    }
}
