package pl.simplehome.panel;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Po restarcie telefonu wznawia usługę nasłuchu alarmów (jeśli apka była skonfigurowana). */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (action == null) return;
        if (action.equals(Intent.ACTION_BOOT_COMPLETED)
                || action.equals("android.intent.action.QUICKBOOT_POWERON")
                || action.equals(Intent.ACTION_MY_PACKAGE_REPLACED)) {
            if (AlarmPrefs.configured(context)) {
                AlarmService.start(context);
            }
            HotwordService.start(context); // sam sprawdza, czy nasłuch „hej dom" jest włączony
            LocationService.start(context); // sam sprawdza, czy udostępnianie pozycji jest włączone
        }
    }
}
