package pl.simplehome.panel;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * Pełnoekranowy alarm pokazywany nad ekranem blokady. Dźwięk i wibrację prowadzi AlarmService
 * (żeby grały też bez pełnego ekranu). Ten ekran pokazuje treść alarmu i pozwala go wyciszyć
 * (wysyła ACTION_SILENCE do usługi) lub przejść do panelu (rozbrojenie PIN-em w panelu).
 */
public class AlarmActivity extends Activity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        showOverLockscreen();
        setContentView(buildUi());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        setContentView(buildUi());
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
        silence.setOnClickListener(v -> { silence(); finish(); });
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(dp(260), LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(16);
        root.addView(silence, lp);

        Button panel = new Button(this);
        panel.setText("Otwórz panel");
        panel.setTextSize(18);
        panel.setAllCaps(false);
        panel.setOnClickListener(v -> {
            silence();
            startActivity(new Intent(this, MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP));
            finish();
        });
        LinearLayout.LayoutParams lp2 = new LinearLayout.LayoutParams(dp(260), LinearLayout.LayoutParams.WRAP_CONTENT);
        lp2.topMargin = dp(12);
        root.addView(panel, lp2);

        return root;
    }

    /** Powiedz usłudze, żeby zatrzymała dźwięk/wibrację i zdjęła powiadomienie alarmu. */
    private void silence() {
        try {
            startService(new Intent(this, AlarmService.class).setAction(AlarmService.ACTION_SILENCE));
        } catch (Exception ignored) {}
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
