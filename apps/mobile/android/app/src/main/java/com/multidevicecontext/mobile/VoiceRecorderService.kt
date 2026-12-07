package com.multidevicecontext.mobile

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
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
        private const val ITEM = "itemId"
        private const val CHANNEL = "voice-recording"
        private const val NOTIFICATION_ID = 4081
        private const val LEVEL_INTERVAL_MS = 83L
        @Volatile private var running: VoiceRecorderService? = null

        fun startIntent(context: Context, itemId: String) =
            Intent(context, VoiceRecorderService::class.java).setAction(START).putExtra(ITEM, itemId)

        fun stopIntent(context: Context, itemId: String) =
            Intent(context, VoiceRecorderService::class.java).setAction(STOP).setData(Uri.parse("mdc-recording:$itemId")).putExtra(ITEM, itemId)

        fun stop(itemId: String) {
            running?.let { service -> service.operations.post { service.finish(itemId, true) } }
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
    private var activeStartId = 0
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
        val itemId = intent?.getStringExtra(ITEM)
        if (itemId == null) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        if (intent.action == STOP) {
            runtime.beginSaving(itemId)
            operations.post {
                // A notification action advances the service start ID even if its recording has gone.
                activeStartId = startId
                finish(itemId, true)
            }
            return START_NOT_STICKY
        }
        val capture = runtime.active(itemId)
        if (capture == null || intent.action != START) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(itemId), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            operations.post { begin(capture, startId) }
        } catch (_: RuntimeException) {
            runtime.fail(itemId, "Allow microphone access to record.")
            tone(false)
            stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    private fun begin(capture: VoiceCapture, startId: Int) {
        if (runtime.active(capture.itemId) != capture) {
            main.post { stopSelf(startId) }
            return
        }
        activeStartId = startId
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
            tone(true, starting = true)
        } catch (_: Exception) {
            finish(capture.itemId, false, failure = true)
        }
    }

    private fun finish(itemId: String, save: Boolean, failure: Boolean = false, limitReason: Int? = null) {
        val requestedStartId = activeStartId
        val capture = recording?.takeIf { it.itemId == itemId }
        if (capture == null) {
            if (recording == null && requestedStartId != 0) main.post { stopSelf(requestedStartId) }
            return
        }
        val shouldSave = save && runtime.beginSaving(itemId)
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
        main.post { stopSelf(requestedStartId) }
    }

    private fun encodedDurationMs(path: String): Int? = runCatching {
        val metadata = MediaMetadataRetriever()
        try {
            metadata.setDataSource(path)
            if (metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO) != "yes") return null
            metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toIntOrNull()?.takeIf { it > 0 }
        } finally { metadata.release() }
    }.getOrNull()

    private fun notification(itemId: String): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, getString(R.string.voice_recording), NotificationManager.IMPORTANCE_LOW))
        val stopAction = PendingIntent.getService(this, 0, stopIntent(this, itemId), PendingIntent.FLAG_IMMUTABLE)
        val open = PendingIntent.getActivity(this, 0, Intent(this, VoiceLauncherActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_voice_mic)
            .setContentTitle(getString(R.string.voice_recording))
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, getString(R.string.voice_stop), stopAction).build())
            .setVisibility(Notification.VISIBILITY_SECRET)
            .setOngoing(true)
            .build()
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
