package com.multidevicecontext.mobile

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import android.widget.Toast
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.FutureTask

@CapacitorPlugin(
 name="MdcNative",
 permissions=[Permission(alias="localNetwork", strings=[LocalNetworkAccess.PERMISSION])],
)
class MdcNativePlugin:Plugin() {
 private val worker=NativeRuntime.worker
 private lateinit var inbox:ShareInbox
 private lateinit var clipboardFiles:ShareInbox
 private lateinit var exports:ExportStore
 private lateinit var auth:NativeAuth
 private val prefs by lazy { context.getSharedPreferences("mdc-native",Context.MODE_PRIVATE) }
 @Volatile private var transferGeneration=0L
 private data class PendingSave(val id:String,val callbackId:String,val generation:Long)
 private var pendingSave:PendingSave?=null
 private val updateOwner=UUID.randomUUID().toString()
 private lateinit var updates:AndroidUpdateManager
 @Volatile private var installPermissionPending=false
 override fun load() {
  NativeRuntime.attach(activity);inbox=NativeRuntime.inbox;clipboardFiles=NativeRuntime.clipboard
  exports=NativeRuntime.exports;auth=NativeRuntime.auth;updates=AndroidUpdateManager.get(context)
  updates.attach(updateOwner) {value->notifyListeners("updateState",JSObject(value.toString()))}
  receive(activity.intent)
 }
 override fun handleOnResume() {super.handleOnResume();if(::updates.isInitialized)updates.foreground()}
 override fun handleOnDestroy() {
  pendingSave?.let { saved -> worker.execute { exports.discard(saved.id) } }
  pendingSave=null
  if(::updates.isInitialized)updates.detach(updateOwner)
  super.handleOnDestroy()
 }
 private fun background(call:PluginCall,block:()->Unit) { worker.execute { try { block() } catch(_:Exception) { call.reject("Native operation failed or exceeds limits") } } }
 @PluginMethod fun requestLocalNetworkAccess(call:PluginCall) {
  if (LocalNetworkAccess.allowed(context)) call.resolve()
  else requestPermissionForAlias("localNetwork",call,"localNetworkPermissionResult")
 }
 @PermissionCallback private fun localNetworkPermissionResult(call:PluginCall) {
  if (LocalNetworkAccess.allowed(context)) call.resolve()
  else call.reject(context.getString(R.string.local_network_denied),"LOCAL_NETWORK_DENIED")
 }
 @PluginMethod fun exchangeInstallationSession(call:PluginCall) = background(call) {
  val result=NativeRuntime.installation.session.exchange(requireNotNull(call.getString("accessToken")), VoiceRuntime.get(context)::verifySession)
  call.resolve(JSObject(result.toString()))
 }
 @PluginMethod fun openAccessPanel(call:PluginCall) {
  try { val url=NativeRuntime.installation.panel(requireNotNull(call.getString("deviceId")))
   activity.startActivity(Intent(Intent.ACTION_VIEW,Uri.parse(url)));call.resolve()
  } catch(_:Exception) {call.reject("Could not open access settings")}
 }
 @PluginMethod fun invalidateTransfers(call:PluginCall) {
  transferGeneration++
  background(call) {exports.invalidate();call.resolve()}
 }
 @PluginMethod fun getHour12(call: PluginCall) {
  call.resolve(JSObject().put("hour12", !android.text.format.DateFormat.is24HourFormat(context)))
 }
 @PluginMethod fun getDevice(call:PluginCall) {
  val id=prefs.getString("deviceId",null) ?: UUID.randomUUID().toString().also { prefs.edit().putString("deviceId",it).commit() }
  call.resolve(JSObject().put("id",id).put("name","${Build.MANUFACTURER} ${Build.MODEL}".take(80)))
 }
 @PluginMethod fun getAccessToken(call:PluginCall) { auth.token(call) }
 @PluginMethod fun getPendingSignOutIds(call:PluginCall) = background(call) {
  val pending=inbox.pending()
  val ids=JSArray((0 until pending.length()).map { pending.getJSONObject(it).getString("id") })
  call.resolve(JSObject().put("ids",ids))
 }
 @PluginMethod fun signOut(call:PluginCall) {
  worker.execute { try {
  val values=call.getArray("reviewedNativeIds") ?: JSArray()
  require(values.length()<=4096)
  val reviewed=mutableSetOf<String>()
  var reviewToken:String?=null
  for(i in 0 until values.length()) {
   val value=values.getString(i)
   if(value.startsWith(VOICE_SIGN_OUT_REVIEW_PREFIX)) {
    val nonce=value.removePrefix(VOICE_SIGN_OUT_REVIEW_PREFIX)
    require(reviewToken==null && UUID.fromString(nonce).toString()==nonce)
    reviewToken=value
   } else {
    require(UUID.fromString(value).toString()==value)
    reviewed.add(value)
   }
  }
  inbox.signOut(reviewed) {
   // SecureCredentialsManager.clearCredentials is synchronous. No UI path
   // takes the inbox monitor: receiving intents reads only a volatile epoch.
   val invalidation=FutureTask<Unit> {
    VoiceRuntime.get(context).signOut(reviewed,reviewToken)
    NativeRuntime.installation.session.invalidate();transferGeneration++;auth.signOut()
   }
   activity.runOnUiThread(invalidation)
   try { invalidation.get() } catch (error:java.util.concurrent.ExecutionException) { throw error.cause ?: error }
  }
  clipboardFiles.clear();exports.invalidate();call.resolve()
  } catch (error:NativeSignOutReviewRequired) { call.reject(error.message, "SIGN_OUT_REVIEW_REQUIRED") }
    catch (_:Exception) { call.reject("Native sign-out failed") }
  }
 }
 @PluginMethod fun copyText(call:PluginCall) { activity.runOnUiThread {
  val text=call.getString("text")
  if(text==null || text.toByteArray().size>NativePolicy.MAX_TEXT) {call.reject("Invalid text");return@runOnUiThread}
  (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("Multi Device Context",text));call.resolve()
 } }
 @PluginMethod fun readClipboard(call:PluginCall) { activity.runOnUiThread {
  val clip=(context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).primaryClip
  if(clip==null) {call.resolve(JSObject().put("files",JSArray()));return@runOnUiThread}
  val texts=mutableListOf<String>();val uris=mutableListOf<Uri>()
  for(i in 0 until clip.itemCount) { val item=clip.getItemAt(i);item.text?.let {texts.add(it.toString())};item.uri?.let {uris.add(it)} }
  background(call) {
   val text=texts.joinToString("\n").ifBlank { null }
   if(text==null && uris.isEmpty()) {call.resolve(JSObject().put("files",JSArray()));return@background}
   clipboardFiles.clear()
   val id=UUID.randomUUID().toString();clipboardFiles.capture(id,text,uris.map {incoming(it)})
   val data=clipboardFiles.pending().getJSONObject(0)
   call.resolve(JSObject(data.toString()))
  }
 } }
 @PluginMethod fun beginFile(call:PluginCall) = background(call) {
  val id=exports.begin(requireNotNull(call.getString("name")),requireNotNull(call.getString("contentType")))
  call.resolve(JSObject().put("id",id))
 }
 @PluginMethod fun appendFile(call:PluginCall) = background(call) {
  val encoded=requireNotNull(call.getString("base64"));require(encoded.length<=349528)
  exports.append(requireNotNull(call.getString("id")),Base64.decode(encoded,Base64.NO_WRAP));call.resolve()
 }
 @PluginMethod fun discardFile(call:PluginCall) = background(call) { exports.discard(requireNotNull(call.getString("id")));call.resolve() }
 @PluginMethod fun finishFile(call:PluginCall) = background(call) {
  val action=call.getString("action");require(action in listOf("copy","save","share"))
  val id=requireNotNull(call.getString("id"))
  val generation=transferGeneration
  if(action=="save") {
   val file=exports.prepareSave(id)
   activity.runOnUiThread {
    try {
     check(generation==transferGeneration && !activity.isDestroyed) {"Access changed"}
     check(pendingSave==null) {"A document picker is already open"}
     val intent=Intent(Intent.ACTION_CREATE_DOCUMENT).setType(file.contentType)
      .addCategory(Intent.CATEGORY_OPENABLE).putExtra(Intent.EXTRA_TITLE,file.displayName)
     pendingSave=PendingSave(id,call.callbackId,generation)
     startActivityForResult(call,intent,"savedDocument")
    } catch(_:Exception) {
     if(pendingSave?.callbackId==call.callbackId) pendingSave=null
     background(call) {exports.discard(id);call.reject("Could not open the document picker")}
    }
   }
   return@background
  }
  val file=exports.finish(id)
  val uri=FileProvider.getUriForFile(context,"${context.packageName}.fileprovider",file.file,file.displayName)
  activity.runOnUiThread { try {
   check(generation==transferGeneration) {"Access changed"}
   when(action) {
    "copy" -> { (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newUri(context.contentResolver,file.displayName,uri));call.resolve(JSObject().put("saved",true)) }
    "share" -> {
     val intent=Intent(Intent.ACTION_SEND).setType(file.contentType).putExtra(Intent.EXTRA_STREAM,uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
     intent.clipData=ClipData.newUri(context.contentResolver,file.displayName,uri)
     activity.startActivity(Intent.createChooser(intent,"Share file"));call.resolve(JSObject().put("saved",true))
    }
   }
  } catch(_:Exception) {call.reject("No application available for this action")} }
 }
 @ActivityCallback private fun savedDocument(call:PluginCall?,result:ActivityResult) {
  val saved=pendingSave ?: return
  pendingSave=null
  if(call==null || call.callbackId!=saved.callbackId) {
   worker.execute { exports.discard(saved.id) }
   return
  }
  val uri=result.data?.data
  background(call) {
   val committed=result.resultCode==Activity.RESULT_OK && uri!=null && saved.generation==transferGeneration
   if(committed) exports.saveDocument(saved.id) { context.contentResolver.openOutputStream(requireNotNull(uri),"wt") }
   else exports.discard(saved.id)
   call.resolve(JSObject().put("saved",committed))
  }
 }
 @PluginMethod fun getPendingShares(call:PluginCall) = background(call) {
  val pending=inbox.pending()
  if(inbox.consumeRejections()>0) activity.runOnUiThread {Toast.makeText(context,"An invalid saved share was skipped",Toast.LENGTH_LONG).show()}
  call.resolve(JSObject().put("requests",JSArray(pending.toString())))
 }
 @PluginMethod fun acknowledgeShare(call:PluginCall) = background(call) {inbox.acknowledge(requireNotNull(call.getString("id")));call.resolve()}
 @PluginMethod fun takeNavigation(call:PluginCall) {
  val result=JSObject();prefs.getString("navigation",null)?.let {result.put("contextId",it);prefs.edit().remove("navigation").commit()};call.resolve(result)
 }
 @PluginMethod fun getUpdateState(call:PluginCall) {call.resolve(JSObject(updates.getState().toString()))}
 @PluginMethod fun checkForUpdates(call:PluginCall)=update(call) {updates.check()}
 @PluginMethod fun startUpdate(call:PluginCall)=update(call) {updates.startUpdate()}
 @PluginMethod fun installUpdate(call:PluginCall) {
  if(!context.packageManager.canRequestPackageInstalls()) {
   synchronized(this) {if(installPermissionPending) {call.reject("Installation permission is already being requested");return};installPermissionPending=true}
   try {
    val intent=Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,Uri.parse("package:${context.packageName}"))
    startActivityForResult(call,intent,"unknownSourcesResult")
   } catch(cause:Exception) {installPermissionPending=false;updates.permissionDenied();call.reject("Open Android settings and allow updates for this app")}
   return
  }
  commitUpdate(call)
 }
 @ActivityCallback private fun unknownSourcesResult(call:PluginCall?,result:ActivityResult) {
  installPermissionPending=false
  if(call==null)return
  if(context.packageManager.canRequestPackageInstalls())commitUpdate(call)
  else {updates.permissionDenied();call.reject("Installation permission was not granted")}
 }
 private fun commitUpdate(call:PluginCall) {updates.execute {try {updates.install();call.resolve()} catch(cause:Exception) {call.reject(cause.message ?: "Update installation failed")}}}
 private fun update(call:PluginCall,operation:()->JSONObject) {updates.execute {try {call.resolve(JSObject(operation().toString()))} catch(cause:Exception) {call.reject(cause.message ?: "Update operation failed")}}}
 override fun handleOnNewIntent(intent:Intent) { receive(intent) }
 private fun receive(intent:Intent?) {
  if(intent==null)return
  if(intent.action==Intent.ACTION_VIEW) {
   NativePolicy.contextId(intent.dataString)?.let { id ->
    val intentId=intent.getStringExtra(MainActivity.SHARE_ID)
    if(intentId!=prefs.getString("navigationIntent",null)) {
     prefs.edit().putString("navigation",id).putString("navigationIntent",intentId).commit()
     notifyListeners("navigate",JSObject().put("contextId",id))
    }
   }
   return
  }
  if(intent.action!=Intent.ACTION_SEND && intent.action!=Intent.ACTION_SEND_MULTIPLE)return
  val id=intent.getStringExtra(MainActivity.SHARE_ID) ?: return
  val captureGeneration=inbox.captureGeneration()
  val text=intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
  val uris=mutableListOf<Uri>()
  if(intent.action==Intent.ACTION_SEND) (intent.getParcelableExtra<android.os.Parcelable>(Intent.EXTRA_STREAM) as? Uri)?.let {uris.add(it)}
  else intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)?.let {uris.addAll(it)}
  intent.clipData?.let {clip -> for(i in 0 until clip.itemCount)clip.getItemAt(i).uri?.let {if(!uris.contains(it))uris.add(it)} }
  worker.execute { try {
   inbox.capture(id,text,uris.map {incoming(it)},captureGeneration)
   notifyListeners("shareReceived",JSObject())
  } catch(_:Exception) {activity.runOnUiThread {Toast.makeText(context,"Share could not be imported. If signing out, finish and share it again; otherwise check the file and size.",Toast.LENGTH_LONG).show()} } }
 }
 private fun incoming(uri:Uri):IncomingFile {
  require(uri.scheme=="content") { "Only content grants accepted" }
  var name="attachment"
  context.contentResolver.query(uri,arrayOf(OpenableColumns.DISPLAY_NAME),null,null,null)?.use {cursor -> if(cursor.moveToFirst())name=cursor.getString(0) ?: name }
  val type=context.contentResolver.getType(uri) ?: "application/octet-stream"
  return IncomingFile(name,type) {requireNotNull(context.contentResolver.openInputStream(uri)) {"Share grant unavailable"}}
 }

}
