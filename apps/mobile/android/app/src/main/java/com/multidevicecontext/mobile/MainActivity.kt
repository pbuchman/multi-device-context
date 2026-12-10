package com.multidevicecontext.mobile

import android.content.Intent
import android.os.Bundle
import android.webkit.PermissionRequest
import androidx.activity.enableEdgeToEdge
import com.getcapacitor.BridgeActivity
import com.getcapacitor.BridgeWebChromeClient
import java.util.UUID

class MainActivity : BridgeActivity() {
    companion object {
        const val SHARE_ID = "mdc.internal.shareId"
        internal const val SAVED_CHAT_TOKEN = "mdc.internal.savedChatToken"
    }

    private val voiceRuntime by lazy { VoiceRuntime.get(this) }
    private var resumed = false
    private val updateRecordingWindow: () -> Unit = {
        RecordingWindowPolicy.apply(window, resumed, voiceRuntime.recordingScreenState())
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        intent.putExtra(SHARE_ID, savedInstanceState?.getString(SHARE_ID) ?: UUID.randomUUID().toString())
        receiveSavedChat(intent)
        registerPlugin(MdcNativePlugin::class.java)
        registerPlugin(MdcVoicePlugin::class.java)
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        bridge?.let { current ->
            current.webView.webChromeClient = object : BridgeWebChromeClient(current) {
                override fun onPermissionRequest(request: PermissionRequest) {
                    if (request.resources.any { it == PermissionRequest.RESOURCE_AUDIO_CAPTURE || it == PermissionRequest.RESOURCE_VIDEO_CAPTURE }) {
                        request.deny()
                    } else {
                        super.onPermissionRequest(request)
                    }
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        VoiceRecorderService.refreshNotificationVisibility()
        voiceRuntime.observe(updateRecordingWindow)
        updateRecordingWindow()
    }

    override fun onPause() {
        resumed = false
        voiceRuntime.unobserve(updateRecordingWindow)
        RecordingWindowPolicy.clear(window)
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString(SHARE_ID, intent.getStringExtra(SHARE_ID))
        super.onSaveInstanceState(outState)
    }

    override fun onNewIntent(intent: Intent) {
        // Capacitor forwards getIntent() through onNewIntent while loading its bridge.
        // Rotate the share ID only for a newly delivered Android intent.
        if (intent !== this.intent || !intent.hasExtra(SHARE_ID)) {
            intent.putExtra(SHARE_ID, UUID.randomUUID().toString())
        }
        setIntent(intent)
        receiveSavedChat(intent)
        super.onNewIntent(intent)
    }

    private fun receiveSavedChat(intent: Intent) {
        // MainActivity is exported. Only the one-time token staged by the recorder carries authority.
        val token = intent.getStringExtra(SAVED_CHAT_TOKEN) ?: return
        intent.removeExtra(SAVED_CHAT_TOKEN)
        VoiceRuntime.get(this).deliverSavedChat(token)
    }
}
