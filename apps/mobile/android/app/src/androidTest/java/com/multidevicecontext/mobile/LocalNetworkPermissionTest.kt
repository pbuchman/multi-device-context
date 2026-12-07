package com.multidevicecontext.mobile

import android.accessibilityservice.AccessibilityServiceInfo
import android.os.Build
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.CountDownLatch

@RunWith(AndroidJUnit4::class)
class LocalNetworkPermissionTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext

    @Test fun handlesDenialThenGrantOnAndroid17AndStartsOnAndroid16() {
        assertTrue("This test requires the opt-in LAN fixture", context.resources.getBoolean(R.bool.mdc_local_network))
        val automation = instrumentation.uiAutomation
        automation.serviceInfo = automation.serviceInfo.apply {
            flags = flags or AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
        }
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            if (Build.VERSION.SDK_INT < 37) {
                assertTrue(LocalNetworkAccess.allowed(context))
                waitFor("the JavaScript bridge") { evaluate(scenario, "typeof window.Capacitor?.Plugins?.MdcNative?.requestLocalNetworkAccess") == "\"function\"" }
                evaluate(scenario, "window.Capacitor.Plugins.MdcNative.requestLocalNetworkAccess().then(() => { window.mdcPermissionTest = 'allowed'; })")
                waitFor("the legacy bridge to complete without a system prompt") { evaluate(scenario, "window.mdcPermissionTest") == "\"allowed\"" }
                return
            }

            assertFalse(LocalNetworkAccess.allowed(context))
            clickPermissionButton("permission_deny_button")
            val denied = JSONObject.quote(context.getString(R.string.local_network_denied))
            waitFor("the app's permission-denied message") { evaluate(scenario, "document.querySelector('[role=alert]')?.textContent") == denied }
            assertFalse(LocalNetworkAccess.allowed(context))
            evaluate(scenario, "document.querySelector('.login-button').click()")
            clickPermissionButton("permission_allow_button")
            waitFor("the Android permission grant") { LocalNetworkAccess.allowed(context) }
            waitFor("the app to leave its permission-denied state") { evaluate(scenario, "document.querySelector('[role=alert]')?.textContent") != denied }
        }
    }

    private fun clickPermissionButton(id: String) {
        waitFor(id) {
            val root = instrumentation.uiAutomation.rootInActiveWindow ?: return@waitFor false
            val packageName = root.packageName.toString()
            packageName.endsWith(".permissioncontroller") &&
                root.findAccessibilityNodeInfosByViewId("$packageName:id/$id")
                    .any { it.performAction(AccessibilityNodeInfo.ACTION_CLICK) }
        }
    }

    private fun evaluate(scenario: ActivityScenario<MainActivity>, script: String): String? {
        val result = AtomicReference<String>()
        val done = CountDownLatch(1)
        scenario.onActivity { activity ->
            activity.bridge.webView.evaluateJavascript(script) { result.set(it); done.countDown() }
        }
        assertTrue("WebView JavaScript did not complete", done.await(5, TimeUnit.SECONDS))
        return result.get()
    }

    private fun waitFor(description: String, condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 30_000L
        while (SystemClock.elapsedRealtime() < deadline) {
            if (condition()) return
            SystemClock.sleep(250)
        }
        throw AssertionError("Timed out waiting for $description")
    }
}
