package com.multidevicecontext.mobile.voicetoggle;

import android.app.Activity;
import android.app.ActivityOptions;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.Display;

public final class VoiceToggleLauncherActivity extends Activity {
    private static final String MDC_PACKAGE = "com.multidevicecontext.mobile";
    private static final String TOGGLE_ACTIVITY = MDC_PACKAGE + ".HardwareVoiceToggleActivity";
    private static final String TOGGLE_ACTION = MDC_PACKAGE + ".action.TOGGLE_VOICE";
    private static final String LAUNCHED_AT = MDC_PACKAGE + ".extra.LAUNCHED_AT";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (savedInstanceState == null) forwardLaunch(getIntent());
        finish();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        forwardLaunch(intent);
        finish();
    }

    private void forwardLaunch(Intent launch) {
        if (!Intent.ACTION_MAIN.equals(launch.getAction()) ||
                getPackageManager().checkSignatures(getPackageName(), MDC_PACKAGE) != PackageManager.SIGNATURE_MATCH) {
            return;
        }

        Intent toggle = new Intent(TOGGLE_ACTION)
                .setClassName(MDC_PACKAGE, TOGGLE_ACTIVITY)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra(LAUNCHED_AT, SystemClock.elapsedRealtime());
        try {
            // DUDU can launch APP1 from an embedded display on its home screen.
            ActivityOptions options = ActivityOptions.makeBasic().setLaunchDisplayId(Display.DEFAULT_DISPLAY);
            startActivity(toggle, options.toBundle());
        } catch (ActivityNotFoundException | SecurityException ignored) {
            // An older installation can lack the receiver or its signature permission.
        }
    }
}
