package com.multidevicecontext.mobile

import android.app.Activity
import android.content.Context
import android.os.Handler
import android.os.Looper
import com.auth0.android.Auth0
import com.auth0.android.authentication.AuthenticationAPIClient
import com.auth0.android.authentication.AuthenticationException
import com.auth0.android.authentication.storage.CredentialsManagerException
import com.auth0.android.authentication.storage.SecureCredentialsManager
import com.auth0.android.authentication.storage.SharedPreferencesStorage
import com.auth0.android.callback.Callback
import com.auth0.android.provider.WebAuthProvider
import com.auth0.android.result.Credentials
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import java.lang.ref.WeakReference

class NativeAuth(private val appContext: Context) {
    private class Request(
        val interactive: Boolean,
        val success: (String) -> Unit,
        val failure: (requiresLogin: Boolean, message: String, code: String?) -> Unit,
    )
    private var activityRef = WeakReference<Activity>(null)
    private val main = Handler(Looper.getMainLooper())
    private val account = Auth0.getInstance(appContext.getString(R.string.com_auth0_client_id), appContext.getString(R.string.com_auth0_domain))
    private val storage = FencedStorage(SharedPreferencesStorage(appContext))
    private val manager = SecureCredentialsManager(AuthenticationAPIClient(account), appContext, storage)
    private val gate = AuthGate<Request>()
    private var refreshing = false
    private var signedOutDuringRefresh = false

    fun attach(next: Activity) { activityRef = WeakReference(next) }

    fun token(call: PluginCall) = request(Request(
        call.getBoolean("interactive", false) == true,
        { call.resolve(JSObject().put("accessToken", it)) },
        { _, message, code -> call.reject(message, code) },
    ))

    internal fun backgroundToken(success: (String) -> Unit, failure: (Boolean) -> Unit) =
        request(Request(false, success) { needsLogin, _, _ -> failure(needsLogin) })

    private fun request(request: Request) {
        main.post {
            if (refreshing && signedOutDuringRefresh) {
                request.failure(true, "Sign out is finishing; retry shortly", null)
                return@post
            }
            val generation = gate.add(request) ?: return@post
            storage.allowWrites()
            signedOutDuringRefresh = false
            refreshing = true
            manager.getCredentials(object : Callback<Credentials, CredentialsManagerException> {
                override fun onSuccess(result: Credentials) {
                    main.post { refreshing = false; complete(generation, result) }
                }

                override fun onFailure(error: CredentialsManagerException) {
                    main.post {
                        refreshing = false
                        if (!gate.isCurrent(generation)) {
                            manager.clearCredentials()
                            return@post
                        }
                        val provider = error.cause as? AuthenticationException
                        val loginRequired = !manager.hasValidCredentials() || provider?.isInvalidRefreshToken == true ||
                            provider?.isRefreshTokenDeleted == true || provider?.isLoginRequired == true
                        if (gate.any { it.interactive }) login(generation)
                        else gate.finish(generation).forEach { it.failure(loginRequired, "Sign in required", "AUTH_REQUIRED") }
                    }
                }
            })
        }
    }

    private fun complete(generation: Long, credentials: Credentials) {
        if (!gate.isCurrent(generation)) {
            manager.clearCredentials()
            return
        }
        gate.finish(generation).forEach { it.success(credentials.accessToken) }
    }

    private fun login(generation: Long) {
        val activity = activityRef.get()
        if (activity == null) {
            gate.finish(generation).forEach { it.failure(true, "Activity unavailable", null) }
            return
        }
        WebAuthProvider.login(account).withScheme("com.multidevicecontext.mobile")
            .withAudience(activity.getString(R.string.mdc_audience)).withConnection(activity.getString(R.string.mdc_connection))
            .withScope("openid profile email offline_access").start(activity, object : Callback<Credentials, AuthenticationException> {
                override fun onSuccess(result: Credentials) {
                    main.post {
                        if (!gate.isCurrent(generation)) return@post
                        try {
                            VoiceRuntime.get(appContext).invalidate()
                            manager.saveCredentials(result)
                            complete(generation, result)
                        } catch (_: Exception) {
                            gate.finish(generation).forEach { it.failure(true, "Could not securely save credentials", null) }
                        }
                    }
                }
                override fun onFailure(error: AuthenticationException) {
                    main.post { gate.finish(generation).forEach { it.failure(true, "Sign in cancelled or failed", "AUTH_REQUIRED") } }
                }
            })
    }

    fun signOut() {
        signedOutDuringRefresh = refreshing
        gate.signOut().forEach { it.failure(true, "Signed out", "AUTH_REQUIRED") }
        storage.blockWrites { manager.clearCredentials() }
    }
}
