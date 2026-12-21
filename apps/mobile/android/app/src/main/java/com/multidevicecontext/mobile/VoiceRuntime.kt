package com.multidevicecontext.mobile

import android.app.Activity
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.system.Os
import android.system.OsConstants
import androidx.core.content.ContextCompat
import java.io.File
import java.net.HttpURLConnection
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import org.json.JSONArray
import org.json.JSONObject

internal const val VOICE_SIGN_OUT_REVIEW_PREFIX = "mdc.voice.review:"
internal class NativeSignOutReviewRequired : IllegalStateException("Local items changed. Review sign-out again.")
internal class VoiceUnavailable(message: String) : IllegalStateException(message)

internal enum class VoiceHandsFreeSource(val preference: String) {
    PINNED_SHORTCUT("handsFree"),
    DUDU_BUTTON("duduHandsFree"),
}

internal class VoiceRuntime private constructor(private val context: Context) {
    companion object {
        @Volatile private var instance: VoiceRuntime? = null
        fun get(context: Context): VoiceRuntime = instance ?: synchronized(this) {
            instance ?: VoiceRuntime(context.applicationContext).also { instance = it }
        }
    }

    private data class Scope(
        val owner: VoiceOwner,
        val destination: VoiceDestination?,
        val version: Int,
        val mode: VoiceAccess,
        val paused: Boolean,
    ) {
        fun permits(target: VoiceDestination) = target.allowed(owner, mode)
    }

    internal data class CapturePermit(
        val owner: VoiceOwner,
        val destination: VoiceDestination,
        val generation: Long,
        val selectionRevision: Long,
    )
    internal data class NewChatPermit(val owner: VoiceOwner, val generation: Long, val credentialRevision: Long)
    internal data class RecordingScreenState(
        val itemId: String?,
        val startedAt: Long?,
        val saving: Boolean,
        val needsLogin: Boolean,
        val lastSavedItemId: String?,
        val lastDiscardedItemId: String?,
        val failed: Boolean,
    )
    internal data class ReviewPermit(val owner: VoiceOwner, val generation: Long, val token: String)

    internal data class LevelObserver(
        val itemId: String, val owner: VoiceOwner?, val binding: Long?, val listener: (String, Float) -> Unit,
    )

    private data class Receipt(val capture: VoiceCapture, val durationMs: Int?, val expiresAt: Long)
    private data class SavedChatLaunch(val token: String, val capture: VoiceCapture)
    internal class Upload(
        val entry: VoiceEntry, val generation: Long, val deviceVersion: Int, val mode: VoiceAccess, val credentialRevision: Long,
    ) {
        @Volatile var connection: HttpURLConnection? = null
    }

    private val prefs = context.getSharedPreferences("mdc-voice", Context.MODE_PRIVATE)
    private val main = Handler(Looper.getMainLooper())
    private val listeners = CopyOnWriteArrayList<() -> Unit>()
    private val levelSubscriptions = mutableMapOf<(String, Float) -> Unit, LevelObserver>()
    private val outbox = VoiceOutbox(File(context.noBackupFilesDir, "voice"), ::syncDirectory)
    private var scope = loadScope()
    // The persisted selection survives process death for manual recording. A live chat does not.
    private var chatOpen = false
    private var verified: Pair<VoiceOwner, Int>? = null
    private var rendererOwner: VoiceOwner? = null
    private var revocationReview: ReviewPermit? = null
    private var completedReviewToken: String? = null
    private var credentialRevision = 0L
    private var generation = 0L
    private var selectionRevision = 0L
    private var capture: VoiceCapture? = null
    private var phase = Phase.IDLE
    private var startedAt: Long? = null
    private var lastSaved: VoiceCapture? = null
    private var lastDiscardedItemId: String? = null
    private var stagedSavedChat: SavedChatLaunch? = null
    private var pendingSavedChat: VoiceCapture? = null
    private var lastHandsFreeAt: Long? = null
    private var error: String? = null
    private var notice: String? = null
    private val uploads = mutableMapOf<String, Upload>()
    private val receipts = ArrayDeque<Receipt>()

    private enum class Phase { IDLE, STARTING, RECORDING, SAVING }

    fun observe(listener: () -> Unit) { listeners.add(listener) }
    fun unobserve(listener: () -> Unit) { listeners.remove(listener) }
    private fun changed() { main.post { listeners.forEach { it() } } }

    @Synchronized fun observeLevel(itemId: String, owner: VoiceOwner?, binding: Long?, listener: (String, Float) -> Unit) {
        val observer = LevelObserver(itemId, owner, binding, listener)
        val current = capture
        if (current == null || !isCurrentRecording(current) || !canReceiveLevel(current, observer)) {
            unobserveLevel(listener)
        } else if (levelSubscriptions[listener] != observer) {
            levelSubscriptions[listener] = observer
            VoiceRecorderService.refreshLevelSampling()
        }
    }

    @Synchronized fun unobserveLevel(listener: (String, Float) -> Unit) {
        if (levelSubscriptions.remove(listener) != null) VoiceRecorderService.refreshLevelSampling()
    }

    @Synchronized fun levelObservers(current: VoiceCapture): List<LevelObserver> {
        if (!isCurrentRecording(current)) return emptyList()
        return levelSubscriptions.values.filter { canReceiveLevel(current, it) }
    }

    @Synchronized fun deliverLevel(current: VoiceCapture, observers: List<LevelObserver>, level: Float) {
        if (!isCurrentRecording(current)) return
        for (observer in observers) {
            // A paused or reloaded surface may have subscribed again since the sample was taken.
            if (levelSubscriptions[observer.listener] === observer && canReceiveLevel(current, observer)) {
                observer.listener(current.itemId, level)
            }
        }
    }

    private fun isCurrentRecording(current: VoiceCapture) = capture === current && phase == Phase.RECORDING &&
        scope?.let { !it.paused && it.owner == current.owner && it.permits(current.destination) } == true

    private fun canReceiveLevel(current: VoiceCapture, observer: LevelObserver) = observer.itemId == current.itemId &&
        (observer.owner == null || (observer.owner == current.owner && visible(observer.owner, observer.binding)))

    private fun syncDirectory(file: File) {
        val fd = Os.open(file.absolutePath, OsConstants.O_RDONLY, 0)
        try { Os.fsync(fd) } finally { Os.close(fd) }
    }

    private fun loadScope(): Scope? = runCatching {
        val json = JSONObject(prefs.getString("scope", null) ?: return null)
        Scope(
            VoiceOwner(json.getString("uid"), json.getString("deviceId")),
            if (json.has("contextId")) VoiceDestination(json.getString("contextId"), json.getBoolean("createsContext"),
                json.optString("originDeviceId").takeIf { it.isNotEmpty() }) else null,
            json.getInt("version"),
            VoiceAccess.parse(json.optString("mode", "own")),
            json.getBoolean("paused"),
        )
    }.getOrNull()

    private fun persistScope(value: Scope?) {
        val edit = prefs.edit()
        if (value == null) edit.remove("scope") else {
            val json = JSONObject().put("uid", value.owner.uid).put("deviceId", value.owner.deviceId)
                .put("version", value.version).put("mode", value.mode.wireValue).put("paused", value.paused)
            value.destination?.let {
                json.put("contextId", it.contextId).put("createsContext", it.createsContext).put("originDeviceId", it.originDeviceId)
            }
            edit.putString("scope", json.toString())
        }
        check(edit.commit())
        scope = value
    }

    @Synchronized fun verifySession(result: JSONObject) {
        val device = result.getJSONObject("device")
        val owner = VoiceOwner(result.getString("uid"), device.getString("id"))
        val version = device.getInt("version")
        val mode = VoiceAccess.parse(device.getString("mode"))
        require(version > 0 && device.getString("platform") == "android")
        val prior = scope
        if (prior?.owner != owner || prior.version != version || prior.mode != mode) {
            fence()
            persistScope(Scope(owner, null, version, mode, true))
        } else if (!prior.paused) {
            // Reopening the same installation can recover a note whose job was lost after save.
            // Unique work with KEEP preserves any attempt already running or waiting to retry.
            runCatching {
                VoiceWork.scheduleRecovery(context)
                recoverUploads()
            }
        }
        verified = owner to version
        rendererOwner = owner
        revocationReview = null
        completedReviewToken = null
        changed()
    }

    @Synchronized fun configure(owner: VoiceOwner, destination: VoiceDestination, chatOpen: Boolean = true): Long {
        val known = verified ?: throw VoiceUnavailable("Sign in to record voice notes.")
        check(known.first == owner && scope?.owner == owner)
        val before = requireNotNull(scope)
        val target = if (destination.createsContext) destination.copy(originDeviceId = owner.deviceId) else destination
        val changedScope = before.destination != target || before.paused
        if (changedScope) {
            selectionRevision++
            val current = before.copy(destination = target, paused = false)
            persistScope(current)
            if (before.paused) error = null
            VoiceWork.scheduleRecovery(context)
            outbox.entries(owner).filter { !it.failed && current.permits(it.capture.destination) }
                .forEach { VoiceWork.enqueue(context, it.capture.itemId, replace = before.paused) }
        }
        this.chatOpen = chatOpen
        changed()
        return generation
    }

    @Synchronized fun closeChat() {
        chatOpen = false
    }

    @Synchronized fun invalidate() {
        val before = scope
        fence()
        verified = null
        rendererOwner = null
        if (before != null) persistScope(before.copy(destination = null, paused = true))
        changed()
    }

    @Synchronized fun invalidateRenderer(owner: VoiceOwner?, binding: Long?): ReviewPermit? {
        // The current shell may detect a policy change before it binds a chat.
        if (if (owner == null) verified == null else !visible(owner, binding)) return null
        val reviewOwner = scope?.owner ?: return null
        invalidate()
        return ReviewPermit(reviewOwner, generation, VOICE_SIGN_OUT_REVIEW_PREFIX + UUID.randomUUID())
            .also { revocationReview = it }
    }

    private fun currentReview(permit: ReviewPermit?) = permit != null && permit == revocationReview &&
        permit.generation == generation && scope?.owner == permit.owner && scope?.paused == true && verified == null

    @Synchronized fun reviewSignOut(target: VoiceOwner, owner: VoiceOwner?, binding: Long?, permit: ReviewPermit?): JSONObject {
        val revoked = permit?.takeIf { it.owner == target && currentReview(it) }
        val authorized = if (owner == null) verified?.first == target else owner == target && visible(owner, binding)
        if (revoked == null && !authorized) throw VoiceUnavailable("This account's sign-out review has expired.")
        val pending = JSONArray(outbox.entries(target).map { it.capture.itemId })
        val active = capture?.takeIf { revoked == null && it.owner == target }?.itemId
        return JSONObject().put("pending", pending).put("active", JSONArray(listOfNotNull(active)))
            .put("reviewToken", revoked?.token)
    }

    /** Other accounts' held recordings are outside this review and remain private. */
    @Synchronized fun signOut(reviewedIds: Set<String>, reviewToken: String? = null) {
        val before = scope
        if (before == null && reviewToken != null && reviewToken == completedReviewToken) return
        val activeReview = revocationReview?.takeIf(::currentReview)
        if (reviewToken != activeReview?.token) throw NativeSignOutReviewRequired()
        val entries = before?.owner?.let(outbox::entries).orEmpty()
        if (entries.any { it.capture.itemId !in reviewedIds } || capture?.itemId?.let { it !in reviewedIds } == true) {
            throw NativeSignOutReviewRequired()
        }
        // Already-fenced revoked sessions retain their review token until cleanup succeeds.
        if (activeReview == null) fence()
        verified = null
        rendererOwner = null
        if (before != null) persistScope(before.copy(destination = null, paused = true))
        entries.forEach(outbox::remove)
        prefs.edit().apply {
            for (source in VoiceHandsFreeSource.entries) {
                remove("${source.preference}Uid")
                remove("${source.preference}Device")
            }
        }.apply()
        persistScope(null)
        if (activeReview != null) fence()
        completedReviewToken = reviewToken
        changed()
    }

    private fun fence() {
        chatOpen = false
        generation++
        revocationReview = null
        completedReviewToken = null
        val oldCapture = capture
        capture = null
        phase = Phase.IDLE
        clearSavedChat()
        uploads.values.forEach { upload ->
            upload.connection?.disconnect()
            VoiceWork.cancel(context, upload.entry.capture.itemId)
        }
        uploads.clear()
        scope?.owner?.let(outbox::entries).orEmpty().forEach { VoiceWork.cancel(context, it.capture.itemId) }
        receipts.clear()
        error = null
        notice = null
        lastDiscardedItemId = null
        oldCapture?.let(::discardCapture)
    }

    private fun discardCapture(value: VoiceCapture) {
        VoiceRecorderService.abort(context, value.itemId)
        outbox.discard(value)
    }

    @Synchronized fun handsFreeEnabled(source: VoiceHandsFreeSource = VoiceHandsFreeSource.PINNED_SHORTCUT): Boolean {
        val current = scope ?: return false
        return prefs.getString("${source.preference}Uid", null) == current.owner.uid &&
            prefs.getString("${source.preference}Device", null) == current.owner.deviceId && !current.paused
    }

    @Synchronized fun enableHandsFree(enabled: Boolean, source: VoiceHandsFreeSource = VoiceHandsFreeSource.PINNED_SHORTCUT) {
        val current = scope ?: throw VoiceUnavailable("Open Multi Device Context to sign in.")
        val edit = prefs.edit()
        val uidKey = "${source.preference}Uid"
        val deviceKey = "${source.preference}Device"
        if (enabled && !current.paused) edit.putString(uidKey, current.owner.uid).putString(deviceKey, current.owner.deviceId)
        else edit.remove(uidKey).remove(deviceKey)
        check(edit.commit())
        changed()
    }

    @Synchronized fun canRecord() = scope?.let { value ->
        !value.paused && value.destination?.let(value::permits) == true
    } == true
    @Synchronized fun isRecording() = capture != null

    @Synchronized fun capturePermit(owner: VoiceOwner?, binding: Long?): CapturePermit {
        if (owner != null && !visible(owner, binding)) throw VoiceUnavailable("Sign in to record voice notes.")
        val current = scope?.takeUnless { it.paused }
            ?: throw VoiceUnavailable("Open Multi Device Context to sign in.")
        val target = current.destination?.takeIf(current::permits)
            ?: throw VoiceUnavailable("Open Multi Device Context to choose an available chat.")
        return CapturePermit(current.owner, target, generation, selectionRevision)
    }

    @Synchronized fun requireCapturePermit(permit: CapturePermit, owner: VoiceOwner?, binding: Long?) {
        if (capture != null || runCatching { capturePermit(owner, binding) }.getOrNull() != permit) {
            throw VoiceUnavailable("The recording destination changed. Tap Record again.")
        }
    }

    @Synchronized fun newChatPermit(): NewChatPermit {
        val current = scope?.takeUnless { it.paused }
            ?: throw VoiceUnavailable("Open Multi Device Context to sign in.")
        return NewChatPermit(current.owner, generation, credentialRevision)
    }

    @Synchronized fun startNewChat(activity: Activity, permit: NewChatPermit) {
        if (newChatPermit() != permit) throw VoiceUnavailable("The recording session changed. Tap Record again.")
        if (capture != null) return
        startFreshRecording(activity, permit.owner)
    }

    private fun startFreshRecording(activity: Activity, owner: VoiceOwner): String {
        val target = VoiceDestination(UUID.randomUUID().toString(), true, owner.deviceId)
        return start(activity, owner, target)
    }

    @Synchronized fun recordingScreenState() = RecordingScreenState(
        capture?.itemId, startedAt.takeIf { capture != null }, phase == Phase.SAVING,
        scope?.paused != false, lastSaved?.itemId, lastDiscardedItemId, error != null,
    )

    private fun canOpenSavedChat(saved: VoiceCapture) = scope?.let {
        !it.paused && it.owner == saved.owner && it.permits(saved.destination)
    } == true

    @Synchronized fun stageSavedChat(itemId: String): String? {
        val saved = lastSaved?.takeIf { it.itemId == itemId && canOpenSavedChat(it) } ?: return null
        return UUID.randomUUID().toString().also { stagedSavedChat = SavedChatLaunch(it, saved) }
    }

    @Synchronized fun deliverSavedChat(token: String) {
        val launch = stagedSavedChat?.takeIf { it.token == token } ?: return
        stagedSavedChat = null
        if (canOpenSavedChat(launch.capture)) {
            pendingSavedChat = launch.capture
            changed()
        }
    }

    @Synchronized fun acknowledgeSavedChat(owner: VoiceOwner, binding: Long?, contextId: String, itemId: String) {
        if (!visible(owner, binding)) return
        val saved = pendingSavedChat?.takeIf { it.owner == owner && canOpenSavedChat(it) } ?: return
        if (saved.destination.contextId == contextId && saved.itemId == itemId) {
            pendingSavedChat = null
            changed()
        }
    }

    private fun clearSavedChat() {
        lastSaved = null
        stagedSavedChat = null
        pendingSavedChat = null
    }

    @Synchronized fun toggle(activity: Activity, owner: VoiceOwner?, binding: Long?,
        handsFreeSource: VoiceHandsFreeSource? = null, permit: CapturePermit? = null): String? {
        if (permit != null) requireCapturePermit(permit, owner, binding)
        if (owner != null && !visible(owner, binding)) throw VoiceUnavailable("Sign in to record voice notes.")
        if (handsFreeSource != null) {
            if (!handsFreeEnabled(handsFreeSource)) return null
            val now = SystemClock.elapsedRealtime()
            if (lastHandsFreeAt?.let { now - it < 750 } == true) return null
            lastHandsFreeAt = now
        }
        val active = capture
        if (active != null) {
            if (phase == Phase.SAVING) return null
            requestStop(active.itemId)
            return active.itemId
        }
        if (handsFreeSource != null && !chatOpen) {
            return startFreshRecording(activity, newChatPermit().owner)
        }
        val target = permit ?: capturePermit(owner, binding)
        return start(activity, target.owner, target.destination)
    }

    private fun start(activity: Activity, owner: VoiceOwner, destination: VoiceDestination): String {
        if (!activity.hasWindowFocus()) throw VoiceUnavailable("Open Multi Device Context to use the microphone.")
        val next = VoiceCapture(owner, destination, UUID.randomUUID().toString(), System.currentTimeMillis())
        capture = next
        phase = Phase.STARTING
        startedAt = null
        lastDiscardedItemId = null
        error = null
        notice = null
        try {
            ContextCompat.startForegroundService(activity, VoiceRecorderService.startIntent(activity, next.itemId))
        } catch (_: RuntimeException) {
            fail(next.itemId, "Could not start recording. Try again.")
            throw VoiceUnavailable("Could not start recording. Try again.")
        }
        changed()
        return next.itemId
    }

    @Synchronized fun requestStop(itemId: String) {
        if (capture?.itemId != itemId || phase == Phase.SAVING) return
        val recording = phase == Phase.RECORDING
        beginSaving(itemId)
        if (recording) VoiceRecorderService.stop(itemId)
    }

    @Synchronized fun beginSaving(itemId: String): Boolean {
        if (capture?.itemId != itemId) return false
        if (phase != Phase.SAVING) {
            phase = Phase.SAVING
            changed()
        }
        return true
    }

    @Synchronized fun cancel(owner: VoiceOwner, binding: Long?, contextId: String, itemId: String): Boolean {
        if (!visible(owner, binding)) return false
        val active = capture?.takeIf {
            it.owner == owner && it.itemId == itemId && it.destination.contextId == contextId
        } ?: return false
        return cancelRecording(active)
    }

    @Synchronized fun cancelFromLauncher(itemId: String): Boolean {
        val active = capture?.takeIf { it.itemId == itemId } ?: return false
        return cancelRecording(active)
    }

    private fun cancelRecording(active: VoiceCapture): Boolean {
        if (!isCurrentRecording(active)) return false
        capture = null
        phase = Phase.IDLE
        startedAt = null
        lastDiscardedItemId = active.itemId
        discardCapture(active)
        changed()
        return true
    }

    @Synchronized fun active(itemId: String): VoiceCapture? = capture?.takeIf { it.itemId == itemId }
    @Synchronized fun prepareAudio(current: VoiceCapture) = outbox.prepare(current)
    @Synchronized fun discardAudio(current: VoiceCapture) = outbox.discard(current)

    @Synchronized fun began(itemId: String) {
        if (capture?.itemId != itemId) return
        startedAt = SystemClock.elapsedRealtime()
        if (phase == Phase.SAVING) VoiceRecorderService.stop(itemId)
        else phase = Phase.RECORDING
        changed()
    }

    @Synchronized fun save(saved: VoiceCapture, encodedMs: Int?, stoppedAt: Long?, limitNotice: String?): Boolean {
        if (capture != saved) {
            outbox.discard(saved)
            return false
        }
        try {
            outbox.commit(saved, resolveVoiceDurationMs(encodedMs, startedAt, stoppedAt))
        } catch (_: Exception) {
            outbox.discard(saved)
            fail(saved.itemId, "Could not save the recording. Try again.")
            return false
        }
        capture = null
        phase = Phase.IDLE
        lastSaved = saved
        error = null
        notice = limitNotice
        // Periodic recovery covers a scheduler failure after the durable commit.
        runCatching { VoiceWork.enqueue(context, saved.itemId) }
        changed()
        return true
    }

    @Synchronized fun fail(itemId: String, message: String) {
        val active = capture?.takeIf { it.itemId == itemId } ?: return
        outbox.discard(active)
        capture = null
        phase = Phase.IDLE
        error = message
        changed()
    }

    private fun visible(owner: VoiceOwner, binding: Long?) = binding == generation &&
        scope?.owner == owner && rendererOwner == owner

    @Synchronized fun snapshot(
        owner: VoiceOwner?, binding: Long?, nativeControl: Boolean = false, permit: ReviewPermit? = null,
    ): JSONObject {
        if (currentReview(permit)) {
            val review = requireNotNull(permit)
            return JSONObject().put("recording", false).put("needsLogin", true).put("pending", JSONArray())
                .put("heldItemIds", JSONArray(outbox.entries(review.owner).map { it.capture.itemId }))
                .put("reviewToken", review.token)
        }
        val current = scope
        val allowed = current != null && (nativeControl || (owner != null && visible(owner, binding)))
        val value = JSONObject().put("recording", allowed && capture != null).put("pending", JSONArray())
        if (!allowed) return value.put("needsLogin", current?.paused != false)
        pendingSavedChat?.takeIf { !nativeControl && it.owner == owner && canOpenSavedChat(it) }?.let {
            value.put("savedChat", JSONObject().put("contextId", it.destination.contextId).put("itemId", it.itemId))
        }
        val active = capture
        if (active != null) {
            value.put("itemId", active.itemId).put("contextId", active.destination.contextId).put("createdAt", active.createdAt)
            value.put("starting", phase == Phase.STARTING).put("saving", phase == Phase.SAVING)
        }
        value.put("needsLogin", current.paused).put("handsFreeEnabled", handsFreeEnabled())
        if (nativeControl) value.put("discarded", lastDiscardedItemId != null)
        error?.let { value.put("error", it) }
        notice?.let { value.put("notice", it) }
        val pending = JSONArray()
        val heldItemIds = JSONArray()
        for (entry in outbox.entries(current.owner)) {
            val item = entry.capture
            if ((current.paused && verified == null) || !current.permits(item.destination)) {
                heldItemIds.put(item.itemId)
                continue
            }
            val status = when {
                current.paused -> "paused"
                entry.failed -> "failed"
                uploads.containsKey(item.itemId) -> "uploading"
                else -> "pending"
            }
            pending.put(JSONObject().put("itemId", item.itemId).put("contextId", item.destination.contextId)
                .put("createdAt", item.createdAt).put("contentType", VOICE_CONTENT_TYPE).put("size", entry.size)
                .put("name", VOICE_FILE_NAME).put("status", status).put("createsContext", item.destination.createsContext)
                .put("originDeviceId", item.destination.originDeviceId).put("durationMs", entry.durationMs))
        }
        val now = SystemClock.elapsedRealtime()
        while (receipts.firstOrNull()?.expiresAt?.let { it <= now } == true) receipts.removeFirst()
        val accepted = JSONArray()
        for (receipt in receipts) {
            if (receipt.capture.owner != current.owner || !current.permits(receipt.capture.destination)) continue
            accepted.put(JSONObject().put("itemId", receipt.capture.itemId).put("contextId", receipt.capture.destination.contextId)
                .put("durationMs", receipt.durationMs))
        }
        return value.put("pending", pending).put("accepted", accepted).put("heldItemIds", heldItemIds)
    }

    private fun requireEntry(owner: VoiceOwner, binding: Long?, contextId: String, itemId: String): VoiceEntry {
        check(visible(owner, binding) && scope?.paused == false)
        return outbox.find(owner, contextId, itemId)?.takeIf { scope?.permits(it.capture.destination) == true }
            ?: throw VoiceUnavailable("Recording is no longer available on this device.")
    }

    @Synchronized fun read(owner: VoiceOwner, binding: Long?, contextId: String, itemId: String, offset: Int, length: Int): ByteArray =
        outbox.read(requireEntry(owner, binding, contextId, itemId), offset, length)

    @Synchronized fun delete(owner: VoiceOwner, binding: Long?, contextId: String, itemId: String, forgetContext: Boolean = false) {
        check(visible(owner, binding) && scope?.paused == false)
        val current = requireNotNull(scope)
        val forget = forgetContext && current.destination?.contextId == contextId
        if (forget) {
            persistScope(current.copy(destination = null))
            chatOpen = false
            selectionRevision++
        }
        val active = capture
        if (active?.owner == owner && active.itemId == itemId && active.destination.contextId == contextId) {
            capture = null
            phase = Phase.IDLE
            discardCapture(active)
            changed()
            return
        }
        val entry = outbox.find(owner, contextId, itemId)?.takeIf { current.permits(it.capture.destination) }
        if (entry != null) {
            uploads.remove(itemId)?.connection?.disconnect()
            VoiceWork.cancel(context, itemId)
            outbox.remove(entry)
        }
        fun matchesRemoved(saved: VoiceCapture?) = saved?.owner == owner &&
            saved.destination.contextId == contextId && (forgetContext || saved.itemId == itemId)
        val removedLatest = matchesRemoved(lastSaved)
        val removedRoute = matchesRemoved(pendingSavedChat)
        if (removedLatest) lastSaved = null
        if (matchesRemoved(stagedSavedChat?.capture)) stagedSavedChat = null
        if (removedRoute) pendingSavedChat = null
        if (entry != null || forget || removedLatest || removedRoute) changed()
    }

    @Synchronized fun retry(owner: VoiceOwner, binding: Long?, contextId: String, itemId: String) {
        check(scope?.paused == false)
        val entry = requireEntry(owner, binding, contextId, itemId)
        if (uploads.containsKey(itemId)) return
        outbox.updateFailure(entry, false)
        VoiceWork.enqueue(context, itemId, replace = true)
        changed()
    }

    @Synchronized fun recoverUploads() {
        val current = scope?.takeUnless { it.paused } ?: return
        outbox.entries(current.owner).filter { !it.failed && current.permits(it.capture.destination) }
            .forEach { VoiceWork.enqueue(context, it.capture.itemId) }
    }

    @Synchronized fun acquireUpload(itemId: String): Upload? {
        val current = scope?.takeUnless { it.paused } ?: return null
        val entry = outbox.entries(current.owner).find {
            it.capture.itemId == itemId && !it.failed && current.permits(it.capture.destination)
        } ?: return null
        if (uploads.containsKey(itemId)) return null
        return Upload(entry, generation, current.version, current.mode, credentialRevision).also { uploads[itemId] = it; changed() }
    }

    @Synchronized fun current(upload: Upload) =
        upload.generation == generation && uploads[upload.entry.capture.itemId] === upload &&
            scope?.let { !it.paused && it.permits(upload.entry.capture.destination) } == true

    @Synchronized fun attachConnection(upload: Upload, connection: HttpURLConnection) {
        if (!current(upload)) throw VoiceUploadCancelled()
        upload.connection = connection
    }

    fun audio(upload: Upload): File = outbox.audio(upload.entry)

    @Synchronized fun accepted(upload: Upload) {
        if (!current(upload)) return
        outbox.remove(upload.entry)
        receipts.addLast(Receipt(upload.entry.capture, upload.entry.durationMs, SystemClock.elapsedRealtime() + 120_000L))
        while (receipts.size > 32) receipts.removeFirst()
        release(upload)
    }

    @Synchronized fun rejected(upload: Upload) {
        if (!current(upload)) return
        outbox.updateFailure(upload.entry, true)
        release(upload)
    }

    @Synchronized fun needsLogin(upload: Upload) {
        if (!current(upload)) return
        val value = requireNotNull(scope)
        // Keep the same-owner sign-out inventory, but require a new verified exchange to unpause.
        verified = null
        credentialRevision++
        chatOpen = false
        selectionRevision++
        persistScope(value.copy(paused = true))
        clearSavedChat()
        lastDiscardedItemId = null
        capture?.let(::discardCapture)
        capture = null
        phase = Phase.IDLE
        uploads.values.forEach { it.connection?.disconnect() }
        uploads.clear()
        receipts.clear()
        changed()
    }

    @Synchronized fun release(upload: Upload) {
        val id = upload.entry.capture.itemId
        if (uploads[id] === upload) {
            uploads.remove(id)
            changed()
        }
    }
}
