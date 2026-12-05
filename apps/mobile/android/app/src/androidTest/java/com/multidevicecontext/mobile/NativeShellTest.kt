package com.multidevicecontext.mobile
import android.content.Intent
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Test
import org.junit.Assert.*
import org.junit.runner.RunWith
@RunWith(AndroidJUnit4::class)
class NativeShellTest {
 @Test fun launchesAndRetainsShareAcrossRecreation() {
  val context=ApplicationProvider.getApplicationContext<android.content.Context>()
  val marker="instrumented share ${java.util.UUID.randomUUID()}"
  val intent=Intent(context,MainActivity::class.java).setAction(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT,marker)
  ActivityScenario.launch<MainActivity>(intent).use { scenario ->
   val inbox=ShareInbox(java.io.File(context.filesDir,"inbox"))
   fun matching():Int {
    val pending=inbox.pending()
    return (0 until pending.length()).count { pending.getJSONObject(it).optString("text")==marker }
   }
   Thread.sleep(1500)
   assertEquals(1,matching());scenario.recreate();Thread.sleep(1000);assertEquals(1,matching())
   scenario.onActivity { assertNotNull(it.bridge.webView) }
  }
 }
}
