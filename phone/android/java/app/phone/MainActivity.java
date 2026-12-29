package app.phone;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.CompoundButton;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.Scanner;
import java.util.UUID;

import javax.net.ssl.HttpsURLConnection;

/** One screen: the laptop's app, shown full size, or a short card when something needs doing. */
public class MainActivity extends Activity {
    private static final int PICK_FILE = 1;
    private static final int ASK_MIC = 2;
    private static final String TAILSCALE = "com.tailscale.ipn";
    /** Gives the page a reading voice, which Android's web view lacks. */
    private static final String VOICE_SHIM = "if(!('speechSynthesis' in window)){"
            + "window.SpeechSynthesisUtterance=function(t){this.text=t};"
            + "window.speechSynthesis={getVoices:function(){return[{localService:true,lang:navigator.language}]},"
            + "addEventListener:function(){},"
            + "cancel:function(){window.phoneSaying=null;PhoneVoice.stop()},"
            + "speak:function(u){window.phoneSaying=u;PhoneVoice.say(String(u.text))}}}";
    private static final String VOICE_DONE =
            "if(window.phoneSaying&&window.phoneSaying.onend){window.phoneSaying.onend();window.phoneSaying=null}";

    private FrameLayout root;
    private WebView web;
    private View card;
    private ValueCallback<Uri[]> filePick;
    private PermissionRequest micAsk;
    private TextToSpeech voice;
    private String waitingToSay;
    private boolean failed;
    private boolean unreachable;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        root = new FrameLayout(this);
        root.setBackgroundColor(getColor(R.color.paper));
        root.setFitsSystemWindows(true);
        setContentView(root);
        if (paired()) open();
        else welcome();
        if (saved == null) read(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        read(intent);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (unreachable && paired()) open();
    }

    @Override
    protected void onDestroy() {
        if (web != null) web.destroy();
        if (voice != null) voice.shutdown();
        super.onDestroy();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (card == null && web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    // ---- pairing ---------------------------------------------------------------------------

    private SharedPreferences store() {
        return getSharedPreferences("laptop", MODE_PRIVATE);
    }

    private boolean paired() {
        return store().contains("token");
    }

    private void read(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if ("app.phone.SETTINGS".equals(action) || Intent.ACTION_APPLICATION_PREFERENCES.equals(action)) {
            intent.setAction(null);
            settings();
            return;
        }
        if (intent.getData() == null) return;
        Link link = Link.fromApp(intent.getDataString(), getString(R.string.scheme));
        intent.setData(null);
        if (link == null) say(getString(R.string.bad_link));
        else confirm(link);
    }

    /** A link can come from anywhere, so the person says yes to the laptop's name first. */
    private void confirm(final Link link) {
        // The counting notice and its tick box are here too, so they are seen before anything is sent.
        LinearLayout notice = new LinearLayout(this);
        notice.setOrientation(LinearLayout.VERTICAL);
        notice.setPadding(dp(20), 0, dp(20), 0);
        notice.addView(countBox());
        new AlertDialog.Builder(this)
                .setTitle(R.string.confirm_title)
                .setMessage(getString(R.string.confirm_text, Link.host(link.origin)))
                .setView(notice)
                .setPositiveButton(R.string.connect, new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        claim(link);
                    }
                })
                .setNegativeButton(android.R.string.cancel, null)
                .show();
    }

    private void claim(final Link link) {
        show(getString(R.string.connecting), getString(R.string.connecting_text), null, null, null, null, new ProgressBar(this));
        new Thread(new Runnable() {
            @Override
            public void run() {
                String problem = null;
                String name = null;
                String token = null;
                try {
                    HttpsURLConnection c = (HttpsURLConnection) new URL(link.origin + "/_phone/claim").openConnection();
                    c.setConnectTimeout(15000);
                    c.setReadTimeout(30000);
                    c.setInstanceFollowRedirects(false);
                    c.setDoOutput(true);
                    c.setRequestProperty("Content-Type", "application/json");
                    JSONObject body = new JSONObject().put("code", link.code).put("name", Build.MODEL);
                    OutputStream out = c.getOutputStream();
                    out.write(body.toString().getBytes("UTF-8"));
                    out.close();
                    boolean ok = c.getResponseCode() == 200;
                    InputStream in = ok ? c.getInputStream() : c.getErrorStream();
                    Scanner scanner = new Scanner(in, "UTF-8").useDelimiter("\\A");
                    JSONObject answer = new JSONObject(scanner.hasNext() ? scanner.next() : "{}");
                    in.close();
                    if (ok) {
                        name = answer.getString("cookie");
                        token = answer.getString("token");
                        if (!name.matches("\\w+") || !token.matches("[\\w-]+")) throw new IOException("odd answer");
                    } else {
                        problem = answer.optString("error", getString(R.string.no_reach));
                    }
                } catch (Exception e) {
                    problem = getString(R.string.no_reach);
                }
                final String said = problem;
                final String cookie = name;
                final String secret = token;
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        if (isDestroyed()) return;
                        if (said != null) {
                            // Keep the laptop that already works, if there is one.
                            if (paired()) open();
                            else welcome();
                            say(said);
                            return;
                        }
                        store().edit().putString("origin", link.origin).putString("cookie", cookie).putString("token", secret).apply();
                        open();
                        say(getString(R.string.paired));
                    }
                });
            }
        }).start();
    }

    private void forget() {
        store().edit().clear().apply();
        CookieManager.getInstance().removeAllCookies(null);
        closeWeb();
        welcome();
    }

    // ---- counting users --------------------------------------------------------------------

    private SharedPreferences counting() {
        return getSharedPreferences("count", MODE_PRIVATE);
    }

    private CheckBox countBox() {
        CheckBox box = new CheckBox(this);
        box.setText(R.string.count_me);
        box.setTextColor(getColor(R.color.soft));
        box.setTextSize(14);
        box.setPadding(dp(8), 0, 0, 0);
        box.setMinHeight(dp(56));
        box.setChecked(counting().getBoolean("on", true));
        box.setOnCheckedChangeListener(new CompoundButton.OnCheckedChangeListener() {
            @Override
            public void onCheckedChanged(CompoundButton button, boolean on) {
                counting().edit().putBoolean("on", on).apply();
            }
        });
        return box;
    }

    /**
     * Once a day, only after the person has seen the notice: a random number made on first use,
     * the app's name and "android". Nothing else. Failures are ignored and nothing waits for it.
     */
    private void countToday() {
        SharedPreferences count = counting();
        if (!count.getBoolean("on", true)) return;
        String today = new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date());
        if (today.equals(count.getString("day", ""))) return;
        String id = count.getString("id", null);
        if (id == null) id = UUID.randomUUID().toString();
        count.edit().putString("id", id).putString("day", today).apply();
        final String body = "{\"p\":\"" + getString(R.string.product) + "\",\"k\":\"user\",\"id\":\"" + id + "\",\"os\":\"android\"}";
        final String address = getString(R.string.count_url);
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    HttpsURLConnection c = (HttpsURLConnection) new URL(address).openConnection();
                    c.setConnectTimeout(3000);
                    c.setReadTimeout(3000);
                    c.setDoOutput(true);
                    c.setRequestProperty("Content-Type", "text/plain");
                    c.setRequestProperty("User-Agent", "app"); // the usual one names the phone model
                    OutputStream out = c.getOutputStream();
                    out.write(body.getBytes("UTF-8"));
                    out.close();
                    c.getResponseCode();
                    c.disconnect();
                } catch (Exception ignored) {
                    // Counting never gets in the way.
                }
            }
        }).start();
    }

    private void settings() {
        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setPadding(dp(20), dp(8), dp(20), 0);
        column.addView(countBox());
        AlertDialog.Builder dialog = new AlertDialog.Builder(this)
                .setTitle(R.string.settings)
                .setView(column)
                .setPositiveButton(R.string.done, null);
        if (paired()) {
            dialog.setNeutralButton(R.string.disconnect, new DialogInterface.OnClickListener() {
                @Override
                public void onClick(DialogInterface d, int which) {
                    forget();
                }
            });
        }
        dialog.show();
    }

    // ---- the laptop's app ------------------------------------------------------------------

    private void closeWeb() {
        if (web == null) return;
        root.removeView(web);
        web.destroy();
        web = null;
    }

    private void open() {
        countToday();
        unreachable = false;
        failed = false;
        closeWeb();
        String origin = store().getString("origin", "");
        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setCookie(origin, store().getString("cookie", "") + "=" + store().getString("token", "")
                + "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=31536000");
        cookies.flush();

        web = new WebView(this);
        web.setBackgroundColor(getColor(R.color.paper));
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setMediaPlaybackRequiresUserGesture(false);
        web.addJavascriptInterface(new Voice(), "PhoneVoice");
        web.setWebViewClient(new Pages(origin));
        web.setWebChromeClient(new Chrome(origin));
        root.addView(web, 0, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        show(getString(R.string.connecting), getString(R.string.connecting_text), null, null, null, null, new ProgressBar(this));
        web.loadUrl(origin + "/");
    }

    private void offline(String title, String text) {
        failed = true;
        unreachable = true;
        show(title, text, getString(R.string.try_again), new Runnable() {
            @Override
            public void run() {
                open();
            }
        }, getString(R.string.open_tailscale), new Runnable() {
            @Override
            public void run() {
                openTailscale();
            }
        }, null);
    }

    private final class Pages extends WebViewClient {
        private final String origin;

        Pages(String origin) {
            this.origin = origin;
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (!request.isForMainFrame()) return false;
            String url = request.getUrl().toString();
            if (Link.same(url, origin)) return false;
            String here = Link.onLaptop(url, origin);
            if (here != null) {
                view.loadUrl(here);
                return true;
            }
            String scheme = request.getUrl().getScheme();
            // Other websites open in the phone's browser, which never gets the laptop's secret.
            if (request.hasGesture()
                    && ("https".equals(scheme) || "http".equals(scheme) || "mailto".equals(scheme))) {
                start(new Intent(Intent.ACTION_VIEW, request.getUrl()));
            }
            return true;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (view != web || failed) return;
            view.evaluateJavascript(VOICE_SHIM, null);
            hideCard();
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (view == web && request.isForMainFrame()) offline(getString(R.string.no_laptop), getString(R.string.no_laptop_text));
        }

        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            handler.cancel();
            if (view == web) offline(getString(R.string.no_laptop), getString(R.string.no_laptop_text));
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
            if (view != web || !request.isForMainFrame()) return;
            if (response.getStatusCode() == 401) {
                failed = true;
                show(getString(R.string.removed), getString(R.string.removed_text), getString(R.string.connect_again), new Runnable() {
                    @Override
                    public void run() {
                        forget();
                    }
                }, null, null, null);
            } else if (response.getStatusCode() >= 500) {
                offline(getString(R.string.not_running), getString(R.string.not_running_text, getString(R.string.app_name)));
            }
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (view == web) {
                root.removeView(web);
                web = null;
                open();
            }
            return true;
        }
    }

    private final class Chrome extends WebChromeClient {
        private final String origin;

        Chrome(String origin) {
            this.origin = origin;
        }

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (filePick != null) filePick.onReceiveValue(null);
            filePick = callback;
            Intent pick = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
                    .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
            try {
                startActivityForResult(Intent.createChooser(pick, null), PICK_FILE);
            } catch (ActivityNotFoundException e) {
                filePick = null;
                return false;
            }
            return true;
        }

        /** Only the microphone, only for the paired laptop, and only in the app that records. */
        @Override
        public void onPermissionRequest(final PermissionRequest request) {
            boolean mic = false;
            for (String resource : request.getResources()) mic |= PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource);
            if (!mic || !Link.same(request.getOrigin().toString(), origin)) {
                request.deny();
            } else if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                request.grant(new String[] {PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            } else {
                micAsk = request;
                requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, ASK_MIC);
            }
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != PICK_FILE || filePick == null) return;
        Uri[] picked = null;
        if (result == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                picked = new Uri[data.getClipData().getItemCount()];
                for (int i = 0; i < picked.length; i++) picked[i] = data.getClipData().getItemAt(i).getUri();
            } else if (data.getData() != null) {
                picked = new Uri[] {data.getData()};
            }
        }
        filePick.onReceiveValue(picked);
        filePick = null;
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        if (request != ASK_MIC || micAsk == null) return;
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
            micAsk.grant(new String[] {PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        } else {
            micAsk.deny();
        }
        micAsk = null;
    }

    private final class Voice {
        @JavascriptInterface
        public void say(final String words) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    speak(words);
                }
            });
        }

        @JavascriptInterface
        public void stop() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    if (voice != null) voice.stop();
                }
            });
        }
    }

    /** The voice engine is only started the first time someone asks for it. */
    private void speak(String words) {
        waitingToSay = words;
        if (voice != null) {
            readOut();
            return;
        }
        voice = new TextToSpeech(this, new TextToSpeech.OnInitListener() {
            @Override
            public void onInit(int status) {
                if (status != TextToSpeech.SUCCESS || voice == null) return;
                voice.setOnUtteranceProgressListener(new Finished());
                readOut();
            }
        });
    }

    /** Android reads a few thousand letters at a time, so a long answer goes in pieces. */
    private void readOut() {
        String words = waitingToSay;
        int most = TextToSpeech.getMaxSpeechInputLength() - 1;
        int mode = TextToSpeech.QUEUE_FLUSH;
        while (words.length() > most) {
            int cut = words.lastIndexOf(' ', most);
            if (cut <= 0) cut = most;
            voice.speak(words.substring(0, cut), mode, null, "part");
            words = words.substring(cut);
            mode = TextToSpeech.QUEUE_ADD;
        }
        voice.speak(words, mode, null, "last");
    }

    private final class Finished extends UtteranceProgressListener {
        @Override
        public void onStart(String id) {
        }

        @Override
        public void onDone(String id) {
            if (!"last".equals(id)) return;
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    if (web != null) web.evaluateJavascript(VOICE_DONE, null);
                }
            });
        }

        @Override
        public void onError(String id) {
            onDone(id);
        }
    }

    // ---- cards -----------------------------------------------------------------------------

    private void welcome() {
        unreachable = false;
        closeWeb();
        show(getString(R.string.welcome), getString(R.string.welcome_text), getString(R.string.open_tailscale), new Runnable() {
            @Override
            public void run() {
                openTailscale();
            }
        }, getString(R.string.type_instead), new Runnable() {
            @Override
            public void run() {
                typeIt();
            }
        }, firstScreen());
    }

    private View firstScreen() {
        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.addView(steps());
        CheckBox box = countBox();
        LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        size.topMargin = dp(14);
        column.addView(box, size);
        return column;
    }

    private View steps() {
        LinearLayout list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        int[] lines = {R.string.step_1, R.string.step_2, R.string.step_3};
        for (int i = 0; i < lines.length; i++) {
            LinearLayout row = new LinearLayout(this);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setPadding(dp(14), dp(14), dp(14), dp(14));
            row.setBackground(round(R.color.card, 18));

            TextView number = new TextView(this);
            number.setText(String.valueOf(i + 1));
            number.setTextColor(Color.WHITE);
            number.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
            number.setGravity(Gravity.CENTER);
            number.setBackground(round(R.color.accent, 16));
            row.addView(number, new LinearLayout.LayoutParams(dp(32), dp(32)));

            TextView line = new TextView(this);
            line.setText(lines[i]);
            line.setTextSize(16);
            line.setTextColor(getColor(R.color.ink));
            line.setPadding(dp(14), 0, 0, 0);
            row.addView(line, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));

            LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            size.topMargin = dp(10);
            list.addView(row, size);
        }
        return list;
    }

    private GradientDrawable round(int color, int radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setCornerRadius(dp(radius));
        shape.setColor(getColor(color));
        return shape;
    }

    private void typeIt() {
        LinearLayout form = new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        final EditText address = field(R.string.address_hint, InputType.TYPE_TEXT_VARIATION_URI);
        final EditText code = field(R.string.code_hint, InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        form.addView(address);
        form.addView(code);
        show(getString(R.string.type_title), getString(R.string.type_text), getString(R.string.connect), new Runnable() {
            @Override
            public void run() {
                Link link = Link.typed(address.getText().toString(), code.getText().toString(),
                        getResources().getInteger(R.integer.port));
                if (link == null) say(getString(R.string.bad_typed));
                else claim(link);
            }
        }, getString(R.string.back), new Runnable() {
            @Override
            public void run() {
                welcome();
            }
        }, form);
    }

    private EditText field(int hint, int kind) {
        EditText field = new EditText(this);
        field.setHint(hint);
        field.setSingleLine(true);
        field.setInputType(InputType.TYPE_CLASS_TEXT | kind);
        field.setTextColor(getColor(R.color.ink));
        field.setHintTextColor(getColor(R.color.soft));
        return field;
    }

    private void hideCard() {
        if (card != null) root.removeView(card);
        card = null;
    }

    private void show(String title, String text, String go, final Runnable onGo, String other, final Runnable onOther, View extra) {
        hideCard();
        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setGravity(Gravity.CENTER_HORIZONTAL);
        column.setPadding(dp(32), dp(32), dp(32), dp(32));

        ImageView icon = new ImageView(this);
        icon.setImageDrawable(getApplicationInfo().loadIcon(getPackageManager()));
        column.addView(icon, new LinearLayout.LayoutParams(dp(84), dp(84)));
        column.addView(words(title, 26, R.color.ink, true));
        column.addView(words(text, 17, R.color.soft, false));
        if (extra != null) column.addView(extra, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        if (go != null) column.addView(button(go, true, onGo));
        if (other != null) column.addView(button(other, false, onOther));

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(getColor(R.color.paper));
        FrameLayout middle = new FrameLayout(this);
        middle.addView(column, new FrameLayout.LayoutParams(Math.min(dp(480), getResources().getDisplayMetrics().widthPixels),
                ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        scroll.addView(middle);
        card = scroll;
        root.addView(card);
    }

    private TextView words(String text, int size, int color, boolean bold) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(size);
        view.setTextColor(getColor(color));
        view.setGravity(Gravity.CENTER);
        view.setLineSpacing(0, 1.15f);
        if (bold) view.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        view.setPadding(0, dp(bold ? 20 : 10), 0, dp(bold ? 0 : 14));
        return view;
    }

    private Button button(String label, boolean main, final Runnable action) {
        Button button = new Button(this);
        button.setText(label);
        button.setAllCaps(false);
        button.setTextSize(18);
        button.setStateListAnimator(null);
        GradientDrawable shape = new GradientDrawable();
        shape.setCornerRadius(dp(28));
        shape.setColor(main ? getColor(R.color.accent) : Color.TRANSPARENT);
        button.setBackground(shape);
        button.setTextColor(main ? Color.WHITE : getColor(R.color.link));
        button.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                action.run();
            }
        });
        LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(56));
        size.topMargin = dp(10);
        button.setLayoutParams(size);
        return button;
    }

    private void openTailscale() {
        Intent app = getPackageManager().getLaunchIntentForPackage(TAILSCALE);
        start(app != null ? app : new Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=" + TAILSCALE)));
    }

    private void start(Intent intent) {
        try {
            startActivity(intent);
        } catch (ActivityNotFoundException e) {
            say(getString(R.string.no_app));
        }
    }

    private void say(String text) {
        Toast.makeText(this, text, Toast.LENGTH_LONG).show();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
