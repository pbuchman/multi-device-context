package com.multidevicecontext.mobile

import android.Manifest
import android.content.Context
import android.media.MediaMetadataRetriever
import android.os.SystemClock
import android.util.Base64
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.rule.GrantPermissionRule
import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerFactory
import androidx.work.WorkerParameters
import androidx.work.testing.WorkManagerTestInitHelper
import java.io.File
import java.net.URL
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.HttpsURLConnection
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class VoiceBackgroundSyncTest {
    @get:Rule val microphone = GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO)

    @Test fun queuedAudioSyncsThroughNativeDeviceSessionAfterLauncherCloses() {
        syncAfterLauncherCloses(malformedFirstReceipt = true)
    }

    @Test fun firstValidReceiptCompletesTheOfflineUploadWithoutReplayingIt() {
        syncAfterLauncherCloses(malformedFirstReceipt = false)
    }

    private fun syncAfterLauncherCloses(malformedFirstReceipt: Boolean) {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val runtime = VoiceRuntime.get(context)
        val owner = VoiceOwner("synthetic_upload_owner", UUID.randomUUID().toString())
        val chatId = UUID.randomUUID().toString()
        val device = JSONObject().put("id", owner.deviceId).put("version", 1).put("platform", "android").put("mode", "all")
        val claims = JSONObject().put("sub", owner.uid).put("mdcDeviceId", owner.deviceId)
        val payload = Base64.encodeToString(claims.toString().toByteArray(), Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
        val idToken = "synthetic.$payload.signature"
        val proof = JSONObject().put("deviceId", owner.deviceId).put("credential", "a".repeat(43))
        val session = InstallationSession(
            { proof }, { _, _ -> fail("Worker must not enroll a new device") },
            { _, _, _ -> error("Worker must use the scoped session request") }, { "synthetic-account" }, "Test",
        )
        val certificate = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
        val serverTls = HandshakeCertificates.Builder().heldCertificate(certificate).build()
        val clientTls = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()

        MockWebServer().use { server ->
            server.useHttps(serverTls.sslSocketFactory(), false)
            val putAttempts = AtomicInteger()
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val body = when {
                        request.path == "/api/session" -> JSONObject().put("uid", owner.uid).put("device", device)
                            .put("customToken", "synthetic-custom-token")
                        request.path?.startsWith("/v1/accounts:signInWithCustomToken?") == true -> JSONObject()
                            .put("idToken", idToken).put("refreshToken", "synthetic-refresh-token").put("expiresIn", "3600")
                        request.path?.startsWith("/api/contexts/$chatId/voice-notes/") == true -> {
                            val itemId = request.path!!.substringBefore('?').substringAfterLast('/')
                            val attempt = putAttempts.incrementAndGet()
                            val acknowledgedId = if (malformedFirstReceipt && attempt == 1) UUID.randomUUID().toString() else itemId
                            return MockResponse().setResponseCode(201).setHeader("Content-Type", "application/json")
                                .setBody(JSONObject().put("contextId", chatId).put("itemId", acknowledgedId).toString())
                        }
                        else -> return MockResponse().setResponseCode(404)
                    }
                    return MockResponse().setHeader("Content-Type", "application/json").setBody(body.toString())
                }
            }
            server.start()

            val factory = object : WorkerFactory() {
                override fun createWorker(appContext: Context, workerClassName: String, workerParameters: WorkerParameters): ListenableWorker? {
                    if (workerClassName != VoiceUploadWorker::class.java.name) return null
                    return VoiceUploadWorker(appContext, workerParameters) { workerContext, voice, job, stopped ->
                        VoiceTransport(workerContext, voice, job, stopped,
                            credentials = { VoiceCredentials(session) { success, _ -> success("synthetic-auth0-token") } },
                            open = { url: URL ->
                                val path = if (url.host == "identitytoolkit.googleapis.com") "${url.path}?key=synthetic" else url.file
                                val local = server.url(path).toUrl().openConnection() as HttpsURLConnection
                                local.sslSocketFactory = clientTls.sslSocketFactory()
                                local
                            }
                        )
                    }
                }
            }
            WorkManagerTestInitHelper.initializeTestWorkManager(context, Configuration.Builder().setWorkerFactory(factory).build())
            val verifiedSession = JSONObject().put("uid", owner.uid).put("device", device)
            runtime.verifySession(verifiedSession)
            val binding = runtime.configure(owner, VoiceDestination(chatId, true))
            var itemId = ""
            try {
                ActivityScenario.launch(VoiceLauncherActivity::class.java).use {
                    onView(withText(R.string.voice_record)).perform(click())
                    await {
                        val state = runtime.snapshot(owner, binding)
                        state.optBoolean("recording") && !state.optBoolean("starting")
                    }
                    itemId = runtime.snapshot(owner, binding).getString("itemId")
                    SystemClock.sleep(1200)
                    onView(withText(R.string.voice_stop)).perform(click())
                    await { runtime.snapshot(owner, binding).getJSONArray("pending").length() == 1 }
                }

                val workManager = WorkManager.getInstance(context)
                val workName = "mdc-voice-$itemId"
                val originalJob = workManager.getWorkInfosForUniqueWork(workName).get(5, TimeUnit.SECONDS).single()
                assertEquals(WorkInfo.State.ENQUEUED, originalJob.state)
                workManager.cancelUniqueWork(workName).result.get(5, TimeUnit.SECONDS)
                assertEquals(0, server.requestCount)
                val localHeader = runtime.read(owner, binding, chatId, itemId, 0, 32)
                val persistedOutbox = VoiceOutbox(File(context.noBackupFilesDir, "voice")) {}
                val persistedNote = requireNotNull(persistedOutbox.find(owner, chatId, itemId))
                val durationMs = MediaMetadataRetriever().use { metadata ->
                    metadata.setDataSource(persistedOutbox.audio(persistedNote).absolutePath)
                    requireNotNull(metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)).toInt()
                }
                assertTrue(durationMs > 0)
                assertEquals(durationMs, persistedNote.durationMs)
                val pending = runtime.snapshot(owner, binding).getJSONArray("pending").getJSONObject(0)
                assertEquals(itemId, pending.getString("itemId"))
                assertEquals(chatId, pending.getString("contextId"))
                assertEquals(durationMs, pending.getInt("durationMs"))
                runtime.verifySession(verifiedSession)
                val restored = workManager.getWorkInfosForUniqueWork(workName).get(5, TimeUnit.SECONDS)
                    .filter { it.state == WorkInfo.State.ENQUEUED }
                assertEquals("Same-owner session verification restores missing upload work", 1, restored.size)
                val job = restored.single()
                assertNotEquals(originalJob.id, job.id)
                val driver = requireNotNull(WorkManagerTestInitHelper.getTestDriver(context))
                driver.setAllConstraintsMet(job.id)
                val finalJob = if (malformedFirstReceipt) {
                    await {
                        workManager.getWorkInfoById(job.id).get(5, TimeUnit.SECONDS)?.let {
                            it.state == WorkInfo.State.ENQUEUED && it.runAttemptCount == 1
                        } == true
                    }
                    assertEquals(1, runtime.snapshot(owner, binding).getJSONArray("pending").length())
                    assertEquals(0, runtime.snapshot(owner, binding).getJSONArray("accepted").length())
                    assertArrayEquals(localHeader, runtime.read(owner, binding, chatId, itemId, 0, 32))
                    runtime.verifySession(verifiedSession)
                    val backedOff = workManager.getWorkInfosForUniqueWork(workName).get(5, TimeUnit.SECONDS)
                        .single { it.state == WorkInfo.State.ENQUEUED }
                    assertEquals(job.id, backedOff.id)
                    assertEquals(1, backedOff.runAttemptCount)
                    runtime.retry(owner, binding, chatId, itemId)
                    val retry = workManager.getWorkInfosForUniqueWork(workName).get(5, TimeUnit.SECONDS)
                        .single { it.state == WorkInfo.State.ENQUEUED }
                    driver.setAllConstraintsMet(retry.id)
                    retry
                } else job
                await { workManager.getWorkInfoById(finalJob.id).get(5, TimeUnit.SECONDS)?.state == WorkInfo.State.SUCCEEDED }

                val exchange = requireNotNull(server.takeRequest(5, TimeUnit.SECONDS))
                assertEquals("/api/session", exchange.path)
                assertEquals("Bearer synthetic-auth0-token", exchange.getHeader("Authorization"))
                val sentProof = JSONObject(exchange.body.readUtf8())
                assertEquals(owner.deviceId, sentProof.getString("deviceId"))
                assertEquals(proof.getString("credential"), sentProof.getString("credential"))
                val mint = requireNotNull(server.takeRequest(5, TimeUnit.SECONDS))
                assertTrue(mint.path!!.startsWith("/v1/accounts:signInWithCustomToken?"))
                assertEquals("https://localhost/", mint.getHeader("Referer"))
                assertEquals("synthetic-custom-token", JSONObject(mint.body.readUtf8()).getString("token"))
                val put = requireNotNull(server.takeRequest(5, TimeUnit.SECONDS))
                assertEquals("PUT", put.method)
                assertEquals("/api/contexts/$chatId/voice-notes/$itemId?new=1&durationMs=$durationMs", put.path)
                assertEquals(VOICE_CONTENT_TYPE, put.getHeader("Content-Type"))
                assertEquals("Bearer $idToken", put.getHeader("Authorization"))
                val original = put.body.readByteArray()
                assertArrayEquals(localHeader, original.copyOfRange(0, 32))
                if (malformedFirstReceipt) {
                    val repeatedPut = requireNotNull(server.takeRequest(5, TimeUnit.SECONDS))
                    assertEquals(put.path, repeatedPut.path)
                    assertEquals("PUT", repeatedPut.method)
                    assertArrayEquals(original, repeatedPut.body.readByteArray())
                }
                runtime.verifySession(verifiedSession)
                val remaining = workManager.getWorkInfosForUniqueWork(workName).get(5, TimeUnit.SECONDS)
                assertTrue(remaining.all { it.state.isFinished })
                assertEquals(if (malformedFirstReceipt) 2 else 1, putAttempts.get())
                assertEquals(if (malformedFirstReceipt) 4 else 3, server.requestCount)
                val state = runtime.snapshot(owner, binding)
                assertEquals(0, state.getJSONArray("pending").length())
                assertEquals(1, state.getJSONArray("accepted").length())
                val accepted = state.getJSONArray("accepted").getJSONObject(0)
                assertEquals(itemId, accepted.getString("itemId"))
                assertEquals(chatId, accepted.getString("contextId"))
                assertEquals(durationMs, accepted.getInt("durationMs"))
                assertThrows(VoiceUnavailable::class.java) { runtime.read(owner, binding, chatId, itemId, 0, 32) }
            } finally {
                runtime.signOut(setOf(itemId))
                // The next case installs a different local server and worker factory.
                WorkManager.getInstance(context).cancelAllWork().result.get(5, TimeUnit.SECONDS)
            }
        }
    }

    private fun await(condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 10_000
        while (!condition() && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(50)
        assertTrue(condition())
    }
}
