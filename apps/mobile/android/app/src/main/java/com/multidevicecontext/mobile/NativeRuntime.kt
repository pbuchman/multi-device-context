package com.multidevicecontext.mobile
import android.app.Activity
import android.content.Context
import java.io.File
import java.util.concurrent.Executors
/** Process-wide owner prevents recreation from deleting an in-flight copy or racing credential rotation. */
object NativeRuntime {
 val worker=Executors.newSingleThreadExecutor()
 lateinit var inbox:ShareInbox;private set
 lateinit var clipboard:ShareInbox;private set
 lateinit var exports:ExportStore;private set
 lateinit var installation:NativeInstallation;private set
 lateinit var auth:NativeAuth;private set
 @Synchronized fun initialize(context:Context) {
  if(!::inbox.isInitialized) {
   inbox=ShareInbox(File(context.filesDir,"inbox"));clipboard=ShareInbox(File(context.filesDir,"clipboard"))
   installation=NativeInstallation(context.applicationContext)
   exports=ExportStore(File(context.filesDir,"transfers"));auth=NativeAuth(context.applicationContext)
  }
 }
 @Synchronized fun attach(activity:Activity) {
  initialize(activity);auth.attach(activity)
 }
}
