package pl.simplehome.panel;

import android.app.Activity;
import android.app.KeyguardManager;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * Pełnoekranowy, głośny alarm pokazywany nad ekranem blokady. Dźwięk alarmu zapętlony na strumieniu
 * ALARM (ustawiony na maksimum) + wibracja. „Wycisz” zatrzymuje dźwięk; „Otwórz panel” przechodzi do
 * panelu (tam rozbrojenie PIN-em).
 */
public class AlarmActivity extends Activity {
    private MediaPlayer player;
    private Vibrator vibrator;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        showOverLockscreen();
        setContentView(buildUi());
        startAlarmSound();
        startVibration();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        setContentView(buildUi()); // odśwież treść dla kolejnego alarmu
    }

    private void showOverLockscreen() {
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
            KeyguardManager km = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
            if (km != null) km.requestDismissKeyguard(this, null);
        } else {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                    | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                    | WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD);
        }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    private View buildUi() {
        String title = getIntent().getStringExtra("title");
        String message = getIntent().getStringExtra("message");
        if (title == null || title.isEmpty()) title = "ALARM";

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER);
        root.setBackgroundColor(Color.parseColor("#B91C1C"));
        int pad = dp(24);
        root.setPadding(pad, pad, pad, pad);

        TextView bang = new TextView(this);
        bang.setText("\uD83D\uDEA8");
        bang.setTextSize(64);
        bang.setGravity(Gravity.CENTER);
        root.addView(bang);

        TextView t = new TextView(this);
        t.setText(title);
        t.setTextColor(Color.WHITE);
        t.setTextSize(34);
        t.setGravity(Gravity.CENTER);
        t.setPadding(0, dp(8), 0, 0);
        root.addView(t);

        if (message != null && !message.isEmpty()) {
            TextView m = new TextView(this);
            m.setText(message);
            m.setTextColor(Color.parseColor("#FEE2E2"));
            m.setTextSize(18);
            m.setGravity(Gravity.CENTER);
            m.setPadding(0, dp(12), 0, dp(24));
            root.addView(m);
        }

        Button silence = new Button(this);
        silence.setText("Wycisz");
        silence.setTextSize(20);
        silence.setAllCaps(false);
        silence.setOnClickListener(v -> dismiss());
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(dp(260), LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(16);
        root.addView(silence, lp);

        Button panel = new Button(this);
        panel.setText("Otwórz panel");
        panel.setTextSize(18);
        panel.setAllCaps(false);
        panel.setOnClickListener(v -> openPanel());
        LinearLayout.LayoutParams lp2 = new LinearLayout.LayoutParams(dp(260), LinearLayout.LayoutParams.WRAP_CONTENT);
        lp2.topMargin = dp(12);
        root.addView(panel, lp2);

        return root;
    }

    private void startAlarmSound() {
        try {
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (am != null) {
                int max = am.getStreamMaxVolume(AudioManager.STREAM_ALARM);
                am.setStreamVolume(AudioManager.STREAM_ALARM, max, 0);
            }
            Uri uri = RingtoneManager.getActualDefaultRingtoneUri(this, RingtoneManager.TYPE_ALARM);
            if (uri == null) uri = RingtoneManager.getActualDefaultRingtoneUri(this, RingtoneManager.TYPE_RINGTONE);
            if (uri == null) uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
            player = new MediaPlayer();
            player.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build());
            player.setDataSource(this, uri);
            player.setLooping(true);
            player.prepare();
            player.start();
        } catch (Exception ignored) {}
    }

    private void startVibration() {
        vibrator = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
        if (vibrator == null || !vibrator.hasVibrator()) return;
        long[] pattern = {0, 600, 400};
        if (Build.VERSION.SDK_INT >= 26) {
            vibrator.vibrate(VibrationEffect.createWaveform(pattern, 0));
        } else {
            vibrator.vibrate(pattern, 0);
        }
    }

    private void dismiss() {
        stopAlarm();
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(2002);
        finish();
    }

    private void openPanel() {
        stopAlarm();
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(2002);
        Intent i = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        startActivity(i);
        finish();
    }

    private void stopAlarm() {
        try { if (player != null) { player.stop(); player.release(); player = null; } } catch (Exception ignored) {}
        try { if (vibrator != null) vibrator.cancel(); } catch (Exception ignored) {}
    }

    @Override
    protected void onDestroy() {
        stopAlarm();
        super.onDestroy();
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
