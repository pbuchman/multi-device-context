package com.multidevicecontext.mobile

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat

internal object LocalNetworkAccess {
    const val PERMISSION = Manifest.permission.ACCESS_LOCAL_NETWORK

    fun allowed(context: Context): Boolean =
        Build.VERSION.SDK_INT < 37 ||
            !context.resources.getBoolean(R.bool.mdc_local_network) ||
            ContextCompat.checkSelfPermission(context, PERMISSION) == PackageManager.PERMISSION_GRANTED
}
