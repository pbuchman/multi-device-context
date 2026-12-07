package com.multidevicecontext.mobile

import android.content.Context
import android.net.Uri
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.PeriodicWorkRequest
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

internal class VoiceUploadCancelled : IOException()
internal class VoiceLoginRequired : IOException()
private class VoiceHttpFailure(val stage: String, val status: Int) : IOException()
private class VoiceReceiptMismatch : IOException()
private const val VOICE_UPLOAD_LOG = "MdcVoiceUpload"

internal object VoiceWork {
    const val ITEM = "itemId"
    private const val RECOVERY = "mdc-voice-recovery"
    private val connected = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
    private fun workName(itemId: String) = "mdc-voice-$itemId"

    fun enqueue(context: Context, itemId: String, replace: Boolean = false) {
        val request = OneTimeWorkRequest.Builder(VoiceUploadWorker::class.java)
            .setConstraints(connected)
            .setInputData(workDataOf(ITEM to itemId))
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(workName(itemId), if (replace) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP, request)
    }

    fun scheduleRecovery(context: Context) {
        // Covers a process death between the outbox commit and enqueueing one-time work.
        val request = PeriodicWorkRequest.Builder(VoiceUploadWorker::class.java, 15, TimeUnit.MINUTES)
            .setConstraints(connected)
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(RECOVERY, ExistingPeriodicWorkPolicy.KEEP, request)
    }

    fun cancel(context: Context, itemId: String) {
        WorkManager.getInstance(context).cancelUniqueWork(workName(itemId))
    }
}

class VoiceUploadWorker internal constructor(
    context: Context,
    arguments: WorkerParameters,
    private val createTransport: (Context, VoiceRuntime, VoiceRuntime.Upload, () -> Boolean) -> VoiceTransport,
) : Worker(context, arguments) {
    constructor(context: Context, arguments: WorkerParameters) :
        this(context, arguments, { app, runtime, upload, stopped -> VoiceTransport(app, runtime, upload, stopped) })

    private val runtime = VoiceRuntime.get(context)
    @Volatile private var active: VoiceRuntime.Upload? = null

    override fun doWork(): Result {
        val itemId = inputData.getString(VoiceWork.ITEM)
        if (itemId == null) {
            runtime.recoverUploads()
            return Result.success()
        }
        if (!LocalNetworkAccess.allowed(applicationContext)) return Result.retry()
        val upload = runtime.acquireUpload(itemId) ?: return Result.success()
        active = upload
        val transport = createTransport(applicationContext, runtime, upload) { isStopped }
        return try {
            var status = transport.upload()
            if (status == HttpURLConnection.HTTP_UNAUTHORIZED) status = transport.upload(refresh = true)
            when {
                status == HttpURLConnection.HTTP_OK || status == HttpURLConnection.HTTP_CREATED -> {
                    runtime.accepted(upload)
                    Result.success()
                }
                status == HttpURLConnection.HTTP_UNAUTHORIZED -> throw VoiceLoginRequired()
                status == 408 || status == 425 || status == 429 || status >= 500 -> {
                    Log.w(VOICE_UPLOAD_LOG, "Retrying voice upload after HTTP $status")
                    Result.retry()
                }
                else -> {
                    runtime.rejected(upload)
                    Result.failure()
                }
            }
        } catch (_: VoiceUploadCancelled) {
            Result.success()
        } catch (_: VoiceLoginRequired) {
            runtime.needsLogin(upload)
            Result.success()
        } catch (error: Exception) {
            if (!runtime.current(upload)) return Result.success()
            val category = if (error is VoiceHttpFailure) "${error.stage} HTTP ${error.status}" else error.javaClass.simpleName
            Log.w(VOICE_UPLOAD_LOG, "Retrying voice upload after $category")
            Result.retry()
        } finally {
            runtime.release(upload)
            active = null
        }
    }

    override fun onStopped() {
        active?.connection?.disconnect()
        super.onStopped()
    }
}

internal class VoiceCredentials(
    val installation: InstallationSession,
    val accessToken: (success: (String) -> Unit, failure: (Boolean) -> Unit) -> Unit,
)

internal class VoiceTransport(
    private val context: Context,
    private val runtime: VoiceRuntime,
    private val upload: VoiceRuntime.Upload,
    private val isStopped: () -> Boolean,
    private val credentials: () -> VoiceCredentials = {
        NativeRuntime.initialize(context)
        VoiceCredentials(NativeRuntime.installation.session, NativeRuntime.auth::backgroundToken)
    },
    private val open: (URL) -> HttpsURLConnection = { it.openConnection() as HttpsURLConnection },
) {
    private data class CachedToken(
        val owner: VoiceOwner, val generation: Long, val credentialRevision: Long, val value: String, val until: Long,
    )
    companion object {
        private val tokenLock = Any()
        private var token: CachedToken? = null
    }

    private val origin = context.getString(R.string.mdc_app_origin)
    private val capture = upload.entry.capture

    fun upload(refresh: Boolean = false): Int {
        val bearer = firebaseToken(refresh)
        val new = if (capture.destination.createsContext) 1 else 0
        val duration = upload.entry.durationMs?.let { "&durationMs=$it" }.orEmpty()
        val url = "$origin/api/contexts/${capture.destination.contextId}/voice-notes/${capture.itemId}?new=$new$duration"
        return connect(url) { connection ->
            connection.requestMethod = "PUT"
            connection.doOutput = true
            connection.setFixedLengthStreamingMode(upload.entry.size)
            connection.setRequestProperty("Content-Type", VOICE_CONTENT_TYPE)
            connection.setRequestProperty("Authorization", "Bearer $bearer")
            current()
            connection.outputStream.use { sink ->
                runtime.audio(upload).inputStream().use { source ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        current()
                        val count = source.read(buffer)
                        if (count < 0) break
                        sink.write(buffer, 0, count)
                    }
                }
            }
            current()
            val status = connection.responseCode
            if (status == HttpURLConnection.HTTP_OK || status == HttpURLConnection.HTTP_CREATED) {
                val receipt = readJson(connection, 4096)
                if (receipt.optString("contextId") != capture.destination.contextId || receipt.optString("itemId") != capture.itemId) {
                    throw VoiceReceiptMismatch()
                }
            }
            status
        }
    }

    private fun firebaseToken(refresh: Boolean): String = synchronized(tokenLock) {
        current()
        val now = SystemClock.elapsedRealtime()
        if (!refresh) token?.takeIf { it.owner == capture.owner && it.generation == upload.generation && it.credentialRevision == upload.credentialRevision && it.until > now }?.let { return it.value }
        val source = credentials()
        val accessToken = auth0Token(source)
        current()
        val session = try {
            source.installation.exchangeForVoice(accessToken, capture.owner) {
                post("$origin/api/session", it, stage = "installation session", bearer = accessToken)
            }
        } catch (error: VoiceHttpFailure) {
            if (error.status == 401 || error.status == 403 || error.status == 428) throw VoiceLoginRequired()
            throw error
        }
        current()
        val device = session.getJSONObject("device")
        if (device.getInt("version") != upload.deviceVersion || VoiceAccess.parse(device.getString("mode")) != upload.mode) throw VoiceLoginRequired()
        val config = context.assets.open("public/mobile-config.json").bufferedReader().use { JSONObject(it.readText()) }
        val key = config.getJSONObject("firebase").getString("apiKey")
        val response = try {
            post(
                "https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${Uri.encode(key)}",
                JSONObject().put("token", session.getString("customToken")).put("returnSecureToken", true),
                stage = "Firebase token exchange",
                // The bundled Firebase key is restricted to the hosted UI and this Capacitor origin.
                referer = "https://localhost/",
            )
        } catch (error: VoiceHttpFailure) {
            if (error.status == 400 || error.status == 401 || error.status == 403) throw VoiceLoginRequired()
            throw error
        }
        val idToken = response.getString("idToken")
        val claims = JSONObject(String(Base64.decode(idToken.split('.')[1], Base64.URL_SAFE or Base64.NO_WRAP), Charsets.UTF_8))
        // signInWithCustomToken returns identity in the ID token claims.
        if (claims.optString("sub") != capture.owner.uid || claims.optString("mdcDeviceId") != capture.owner.deviceId) {
            throw VoiceLoginRequired()
        }
        val lifetime = response.getString("expiresIn").toLong().coerceIn(0, 3600)
        current()
        token = CachedToken(capture.owner, upload.generation, upload.credentialRevision, idToken, now + (lifetime - 60) * 1000)
        idToken
    }

    private fun auth0Token(source: VoiceCredentials): String {
        val finished = CountDownLatch(1)
        var value: String? = null
        var needsLogin = false
        source.accessToken({ value = it; finished.countDown() }, { needsLogin = it; finished.countDown() })
        repeat(30) {
            current()
            if (finished.await(1, TimeUnit.SECONDS)) {
                if (needsLogin) throw VoiceLoginRequired()
                return value ?: throw IOException("Session renewal unavailable")
            }
        }
        throw IOException("Session renewal timed out")
    }

    private fun post(url: String, body: JSONObject, stage: String, bearer: String? = null, referer: String? = null): JSONObject = connect(url) { connection ->
        connection.requestMethod = "POST"
        connection.doOutput = true
        connection.setRequestProperty("Content-Type", "application/json")
        if (bearer != null) connection.setRequestProperty("Authorization", "Bearer $bearer")
        if (referer != null) connection.setRequestProperty("Referer", referer)
        val bytes = body.toString().toByteArray()
        connection.setFixedLengthStreamingMode(bytes.size)
        current()
        connection.outputStream.use { it.write(bytes) }
        current()
        val status = connection.responseCode
        if (status !in 200..299) throw VoiceHttpFailure(stage, status)
        readJson(connection, 65_536)
    }

    private fun readJson(connection: HttpsURLConnection, maxBytes: Int): JSONObject {
        val response = ByteArrayOutputStream()
        connection.inputStream.use { source ->
            val buffer = ByteArray(4096)
            while (true) {
                current()
                val count = source.read(buffer)
                if (count < 0) break
                require(response.size() + count <= maxBytes)
                response.write(buffer, 0, count)
            }
        }
        return JSONObject(String(response.toByteArray(), Charsets.UTF_8))
    }

    private fun current() {
        if (isStopped() || !runtime.current(upload)) throw VoiceUploadCancelled()
    }

    private fun <T> connect(url: String, operation: (HttpsURLConnection) -> T): T {
        current()
        val target = URL(url)
        require(target.protocol == "https")
        val connection = open(target)
        try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 15_000
            connection.readTimeout = 45_000
            runtime.attachConnection(upload, connection)
            current()
            return operation(connection)
        } finally {
            connection.disconnect()
        }
    }
}
