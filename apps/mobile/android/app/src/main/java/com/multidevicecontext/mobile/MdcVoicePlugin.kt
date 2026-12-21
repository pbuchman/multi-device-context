package com.multidevicecontext.mobile

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.util.Base64
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import androidx.lifecycle.Lifecycle
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.WebViewListener
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

@CapacitorPlugin(name = "MdcVoice", permissions = [Permission(alias = "microphone", strings = [Manifest.permission.RECORD_AUDIO])])
class MdcVoicePlugin : Plugin() {
    private lateinit var runtime: VoiceRuntime
    private var owner: VoiceOwner? = null
    private var binding: Long? = null
    private var review: VoiceRuntime.ReviewPermit? = null
    private var awaitingPermission: VoiceRuntime.CapturePermit? = null
    private var meterItemId: String? = null
    private var resumed = false
    private val listener = {
        if (trustedShell()) {
            refreshLevelMeter()
            notifyListeners("voiceChanged", snapshot())
        }
    }
    private val levelListener = { itemId: String, level: Float ->
        if (!resumed || activity.isDestroyed || !trustedShell()) clearLevelMeter()
        else notifyListeners("voiceLevel", JSObject().put("itemId", itemId).put("level", level.toDouble()))
    }
    private val pageListener = object : WebViewListener() {
        override fun onPageStarted(webView: WebView) {
            runtime.closeChat()
            clearLevelMeter()
        }

        override fun onRenderProcessGone(webView: WebView, detail: RenderProcessGoneDetail): Boolean {
            runtime.closeChat()
            clearLevelMeter()
            return false
        }
    }

    override fun load() {
        runtime = VoiceRuntime.get(context)
        runtime.observe(listener)
        bridge.addWebViewListener(pageListener)
    }

    override fun handleOnResume() {
        super.handleOnResume()
        resumed = true
        listener()
    }

    override fun handleOnPause() {
        resumed = false
        runtime.unobserveLevel(levelListener)
        super.handleOnPause()
    }

    override fun handleOnDestroy() {
        if (::runtime.isInitialized) {
            runtime.closeChat()
            clearLevelMeter()
            runtime.unobserve(listener)
            bridge.removeWebViewListener(pageListener)
        }
        super.handleOnDestroy()
    }

    private fun clearLevelMeter() {
        meterItemId = null
        runtime.unobserveLevel(levelListener)
    }

    private fun refreshLevelMeter() {
        val itemId = meterItemId
        val user = owner
        if (resumed && itemId != null && user != null && trustedShell()) {
            runtime.observeLevel(itemId, user, binding, levelListener)
        } else runtime.unobserveLevel(levelListener)
    }

    private fun trustedShell(): Boolean {
        val url = Uri.parse(bridge.webView.url ?: return false)
        val allowed = Uri.parse(bridge.localUrl)
        return url.scheme == allowed.scheme && url.encodedAuthority == allowed.encodedAuthority
    }

    private fun snapshot() = JSObject(runtime.snapshot(owner, binding, permit = review).toString()).apply {
        if (optBoolean("recording") && !optBoolean("starting") && !optBoolean("saving")) {
            when (RecordingVisibility.read(context)) {
                RecordingVisibility.APP_BLOCKED -> put("recordingVisibility", "app-blocked")
                RecordingVisibility.CHANNEL_BLOCKED -> put("recordingVisibility", "channel-blocked")
                RecordingVisibility.AVAILABLE -> Unit
            }
        }
    }

    private fun action(call: PluginCall, block: () -> Unit) {
        activity.runOnUiThread {
            if (!trustedShell() || activity.isDestroyed) {
                call.reject("Voice notes are available in Multi Device Context.")
                return@runOnUiThread
            }
            try { block() }
            catch (error: VoiceUnavailable) { call.reject(error.message, "VOICE_UNAVAILABLE") }
            catch (_: Exception) { call.reject("Could not access voice notes.", "VOICE_UNAVAILABLE") }
        }
    }

    @PluginMethod fun configure(call: PluginCall) = action(call) {
        val user = VoiceOwner(requireNotNull(call.getString("uid")), requireNotNull(call.getString("deviceId")))
        val configured = runtime.configure(user, VoiceDestination(
            requireNotNull(call.getString("contextId")), requireNotNull(call.getBoolean("createsContext")), call.getString("originDeviceId"),
        ), chatOpen = call.getBoolean("chatOpen") != false)
        if (owner != user || binding != configured) clearLevelMeter()
        binding = configured
        owner = user
        review = null
        call.resolve(snapshot())
    }

    @PluginMethod fun state(call: PluginCall) = action(call) { call.resolve(snapshot()) }

    @PluginMethod fun acknowledgeSavedChat(call: PluginCall) = withItem(call) { user, contextId, itemId ->
        runtime.acknowledgeSavedChat(user, binding, contextId, itemId)
        call.resolve()
    }

    @PluginMethod fun setMeterVisible(call: PluginCall) = action(call) {
        val itemId = requireNotNull(call.getString("itemId")).also { require(isVoiceId(it)) }
        if (requireNotNull(call.getBoolean("visible"))) {
            val user = owner ?: throw VoiceUnavailable("Sign in to record voice notes.")
            if (runtime.active(itemId)?.owner == user) {
                meterItemId = itemId
                refreshLevelMeter()
            }
        } else if (meterItemId == itemId) clearLevelMeter()
        call.resolve()
    }

    @PluginMethod fun invalidate(call: PluginCall) = action(call) {
        review = runtime.invalidateRenderer(owner, binding) ?: review
        clearLevelMeter()
        owner = null
        binding = null
        awaitingPermission = null
        call.resolve()
    }

    @PluginMethod fun reviewSignOut(call: PluginCall) = action(call) {
        val target = VoiceOwner(requireNotNull(call.getString("uid")), requireNotNull(call.getString("deviceId")))
        call.resolve(JSObject(runtime.reviewSignOut(target, owner, binding, review).toString()))
    }

    @PluginMethod fun openShortcutSettings(call: PluginCall) = action(call) {
        activity.startActivity(Intent(activity, VoiceLauncherActivity::class.java))
        call.resolve()
    }

    @PluginMethod fun openRecordingNotificationSettings(call: PluginCall) = action(call) {
        val visibility = RecordingVisibility.read(context)
        if (visibility != RecordingVisibility.AVAILABLE && !visibility.openSettings(activity)) {
            throw VoiceUnavailable(context.getString(R.string.voice_notification_settings_unavailable))
        }
        call.resolve()
    }

    @PluginMethod fun toggle(call: PluginCall) = action(call) {
        val user = owner ?: throw VoiceUnavailable("Sign in to record voice notes.")
        if (!activity.hasWindowFocus() || !activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
            throw VoiceUnavailable("Open Multi Device Context to use the microphone.")
        }
        if (!runtime.isRecording() && getPermissionState("microphone") != PermissionState.GRANTED) {
            if (awaitingPermission != null) throw VoiceUnavailable("Finish reviewing the microphone permission.")
            awaitingPermission = runtime.capturePermit(user, binding)
            try { requestPermissionForAlias("microphone", call, "microphoneResult") }
            catch (error: RuntimeException) { awaitingPermission = null; throw error }
        } else {
            runtime.toggle(activity, user, binding)
            call.resolve(snapshot())
        }
    }

    @PermissionCallback private fun microphoneResult(call: PluginCall) = action(call) {
        val permit = awaitingPermission
        awaitingPermission = null
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            call.reject("Allow microphone access to record voice notes.", "VOICE_PERMISSION_DENIED")
            return@action
        }
        if (permit == null) throw VoiceUnavailable("Tap Record to use the microphone.")
        fun resume(attempts: Int) {
            if (!activity.hasWindowFocus() && attempts > 0) {
                activity.window.decorView.postDelayed({ resume(attempts - 1) }, 100)
                return
            }
            action(call) {
                val user = owner ?: throw VoiceUnavailable("Sign in to record voice notes.")
                runtime.toggle(activity, user, binding, permit = permit)
                call.resolve(snapshot())
            }
        }
        resume(8)
    }

    @PluginMethod fun read(call: PluginCall) = withItem(call) { user, contextId, itemId ->
        val offset = call.getInt("offset") ?: if (call.data.has("offset")) error("Invalid offset") else 0
        val length = call.getInt("length") ?: if (call.data.has("length")) error("Invalid length") else VOICE_READ_CHUNK
        val bytes = runtime.read(user, binding, contextId, itemId, offset, length)
        call.resolve(JSObject().put("data", Base64.encodeToString(bytes, Base64.NO_WRAP)))
    }

    @PluginMethod fun cancel(call: PluginCall) = withItem(call) { user, contextId, itemId ->
        call.resolve(JSObject().put("cancelled", runtime.cancel(user, binding, contextId, itemId)))
    }

    @PluginMethod fun delete(call: PluginCall) = withItem(call) { user, contextId, itemId ->
        runtime.delete(user, binding, contextId, itemId, call.getBoolean("forgetContext") == true)
        call.resolve()
    }

    @PluginMethod fun retry(call: PluginCall) = withItem(call) { user, contextId, itemId ->
        runtime.retry(user, binding, contextId, itemId)
        call.resolve()
    }

    private fun withItem(call: PluginCall, operation: (VoiceOwner, String, String) -> Unit) = action(call) {
        val user = owner ?: throw VoiceUnavailable("Sign in to access voice notes.")
        val contextId = requireNotNull(call.getString("contextId")).also { require(isVoiceId(it)) }
        val itemId = requireNotNull(call.getString("itemId")).also { require(isVoiceId(it)) }
        operation(user, contextId, itemId)
    }
}
