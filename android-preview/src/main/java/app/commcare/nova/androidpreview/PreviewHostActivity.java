package app.commcare.nova.androidpreview;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Base64;
import android.util.Log;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.TextView;
import android.window.OnBackInvokedDispatcher;

import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import java.io.IOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Runs the signed Preview page where the device can dispatch an automatic callout. */
public final class PreviewHostActivity extends Activity {
    private static final Uri ORIGIN = Uri.parse(BuildConfig.NOVA_ORIGIN);
    private static final String START = "/android-preview/start";
    private static final String FINISH = "/android-preview/finish";
    private static final String AUTHORIZE = "/android-preview/authorize";
    private static final String SESSION = "/api/android-preview/host";
    private static final String CALLOUT_PREFIX = "/android-preview/open#";
    private static final String APP_PATTERN =
            "[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
    private static final String GRANT_PATTERN =
            APP_PATTERN + "(\\.[A-Za-z0-9_-]{43}){3}";
    private static final int URL_ENCODING = Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP;
    private final ExecutorService connection = Executors.newSingleThreadExecutor();
    private int authorizationAttempt;
    private WebView browser;
    private MediaPlayer navigationRecording;
    private PreviewHostChrome chrome;
    private String verifier;
    private String app;
    private String worker;
    private String language;
    private String installation;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::back);
        }
        if (saved != null) {
            verifier = saved.getString("verifier");
            app = saved.getString("app");
            worker = saved.getString("worker");
            language = saved.getString("language");
            installation = saved.getString("installation");
            Uri incoming = getIntent().getData();
            Bundle savedPage = saved.getBundle("preview-page");
            if (incoming == null && savedPage != null) {
                prepareBrowser();
                if (browser.restoreState(savedPage) != null) return;
            }
        }
        open(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        open(intent);
    }

    private void open(Intent intent) {
        Uri location = intent.getData();
        if (!ownOrigin(location) || location.getEncodedPath() == null) {
            status("Open an app in Nova to start Android Preview.");
            return;
        }
        switch (location.getEncodedPath()) {
            case START -> authorize(location);
            case FINISH -> complete(location.getEncodedFragment());
            default -> status("Open an app in Nova to start Android Preview.");
        }
        intent.setData(null);
    }

    private void authorize(Uri location) {
        String requestedApp = location.getQueryParameter("app");
        String requestedWorker = location.getQueryParameter("worker");
        String requestedLanguage = location.getQueryParameter("lang");
        String requestedInstallation = location.getQueryParameter("installation");
        if (requestedApp == null || !requestedApp.matches(APP_PATTERN)
                || (requestedWorker != null && !requestedWorker.matches(APP_PATTERN))
                || (requestedInstallation != null && !requestedInstallation.matches(APP_PATTERN))) {
            status("Open an app in Nova to start Android Preview.");
            return;
        }
        app = requestedApp;
        worker = requestedWorker;
        language = requestedLanguage;
        installation = requestedInstallation;
        authorizationAttempt++;
        byte[] entropy = new byte[32];
        new SecureRandom().nextBytes(entropy);
        verifier = Base64.encodeToString(entropy, URL_ENCODING);
        Uri link = ORIGIN.buildUpon().encodedPath(AUTHORIZE)
                .appendQueryParameter("app", app)
                .appendQueryParameter("challenge", challenge(verifier))
                .build();
        closeBrowser();
        status("Finish connecting this device in your browser.");
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, link));
        } catch (ActivityNotFoundException missing) {
            status("Open Nova in a web browser to connect this device.");
        }
    }

    private void complete(String grant) {
        if (app == null || verifier == null || grant == null || !grant.matches(GRANT_PATTERN)
                || !grant.startsWith(app + ".")) {
            status("Start Android Preview again in Nova to connect this device.");
            return;
        }
        String body = "token=" + grant + "&verifier=" + verifier;
        verifier = null;
        int attempt = authorizationAttempt;
        String destination = "/build/" + app;
        Uri.Builder page = ORIGIN.buildUpon().encodedPath(destination);
        if (worker != null) page.appendQueryParameter("worker", worker);
        if (language != null) page.appendQueryParameter("lang", language);
        if (installation != null) page.appendQueryParameter("installation", installation);
        String preview = page.build().toString();
        status("Connecting this device to Preview.");
        connection.execute(() -> {
            String cookie = redeem(body.getBytes(StandardCharsets.US_ASCII), destination);
            runOnUiThread(() -> {
                if (attempt != authorizationAttempt || isFinishing() || isDestroyed()) return;
                if (cookie == null) {
                    status("Open Android Preview again in Nova to connect this device.");
                    return;
                }
                CookieManager.getInstance().setCookie(BuildConfig.NOVA_ORIGIN, cookie, stored -> {
                    if (attempt != authorizationAttempt || isFinishing() || isDestroyed()) return;
                    if (!Boolean.TRUE.equals(stored)) {
                        status("Open Android Preview again in Nova to connect this device.");
                        return;
                    }
                    prepareBrowser();
                    browser.loadUrl(preview);
                });
            });
        });
    }

    /** Redeem outside the WebView. Its blank document has an opaque browser
     * origin. This request carries the activity's verifier and no browser cookie. */
    private static String redeem(byte[] body, String destination) {
        HttpURLConnection request = null;
        try {
            request = (HttpURLConnection) new URL(BuildConfig.NOVA_ORIGIN + SESSION).openConnection();
            request.setConnectTimeout(10_000);
            request.setReadTimeout(10_000);
            request.setInstanceFollowRedirects(false);
            request.setRequestMethod("POST");
            request.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
            request.setDoOutput(true);
            request.setFixedLengthStreamingMode(body.length);
            try (OutputStream output = request.getOutputStream()) {
                output.write(body);
            }
            int status = request.getResponseCode();
            if (status != HttpURLConnection.HTTP_SEE_OTHER
                    || !destination.equals(request.getHeaderField("Location"))) {
                if (BuildConfig.DEBUG) Log.w("NovaPreviewHost", "Device authorization returned " + status);
                return null;
            }
            String cookie = request.getHeaderField("Set-Cookie");
            String expected = "https".equals(ORIGIN.getScheme())
                    ? "__Host-novaAndroidPreview=" : "novaAndroidPreview=";
            return cookie != null && cookie.startsWith(expected) ? cookie : null;
        } catch (IOException failure) {
            if (BuildConfig.DEBUG) Log.w("NovaPreviewHost", "Device authorization could not connect.");
            return null;
        } finally {
            if (request != null) request.disconnect();
        }
    }

    private void prepareBrowser() {
        closeBrowser();
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true);
        browser = new WebView(this);
        browser.getSettings().setJavaScriptEnabled(true);
        browser.getSettings().setDomStorageEnabled(true);
        browser.getSettings().setAllowFileAccess(false);
        browser.getSettings().setAllowContentAccess(false);
        browser.getSettings().setGeolocationEnabled(true);
        chrome = new PreviewHostChrome(this, PreviewHostActivity::ownOrigin);
        browser.setWebChromeClient(chrome);
        browser.getSettings().setUserAgentString(
                browser.getSettings().getUserAgentString() + " NovaAndroidPreviewHost/1");
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(browser, "NovaPreviewCallout",
                    Collections.singleton(BuildConfig.NOVA_ORIGIN),
                    (view, message, origin, mainFrame, response) -> {
                        if (!mainFrame || !ownOrigin(origin) || message.getType() != WebMessageCompat.TYPE_STRING)
                            return;
                        String href = message.getData();
                        if (href == null || href.length() != CALLOUT_PREFIX.length() + 43
                                || !href.startsWith(CALLOUT_PREFIX)) return;
                        openCallout(view, Uri.parse(BuildConfig.NOVA_ORIGIN + href));
                    });
            WebViewCompat.addWebMessageListener(browser, "NovaPreviewRecording",
                    Collections.singleton(BuildConfig.NOVA_ORIGIN),
                    (view, message, origin, mainFrame, response) -> {
                        if (!mainFrame || !ownOrigin(origin) || !showingPreview(view)
                                || message.getType() != WebMessageCompat.TYPE_STRING) return;
                        playNavigationRecording(message.getData());
                    });
        }
        browser.setWebViewClient(new WebViewClient() {
            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse error) {
                if (!request.isForMainFrame() || !ownOrigin(request.getUrl())) return;
                if (BuildConfig.DEBUG) {
                    Log.w("NovaPreviewHost", "Preview page returned " + error.getStatusCode()
                            + " at " + request.getUrl().getEncodedPath());
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest navigation) {
                return navigation.isForMainFrame() && follow(view, navigation.getUrl(), navigation.hasGesture());
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return follow(view, Uri.parse(url), view.getHitTestResult().getType() != WebView.HitTestResult.UNKNOWN_TYPE);
            }
        });
        setContentView(browser);
    }

    private boolean follow(WebView view, Uri destination, boolean gesture) {
        if (ownOrigin(destination) && isAppPath(destination.getEncodedPath())) return false;
        if (!showingPreview(view)) return true;
        if (PreviewCalloutActivity.capability(destination) != null) openCallout(view, destination);
        else if (gesture) openWorkerLink(destination);
        return true;
    }

    /** CommCare's grid opens a network recording on the Android device.
     * No Nova session headers or cookies travel with the media request. */
    private void playNavigationRecording(String value) {
        if (value == null || value.length() > 8192) return;
        Uri address = Uri.parse(value).normalizeScheme();
        String scheme = address.getScheme();
        if (!("https".equals(scheme) || "http".equals(scheme))
                || address.getHost() == null || address.getHost().isEmpty()) return;
        stopNavigationRecording();
        MediaPlayer player = new MediaPlayer();
        navigationRecording = player;
        player.setOnPreparedListener(ready -> {
            if (navigationRecording == ready) ready.start();
        });
        player.setOnCompletionListener(finished -> {
            if (navigationRecording == finished) stopNavigationRecording();
        });
        player.setOnErrorListener((failed, what, extra) -> {
            if (navigationRecording == failed) stopNavigationRecording();
            return true;
        });
        try {
            player.setDataSource(address.toString());
            player.prepareAsync();
        } catch (IOException | IllegalArgumentException | IllegalStateException | SecurityException failed) {
            stopNavigationRecording();
        }
    }

    private void stopNavigationRecording() {
        MediaPlayer player = navigationRecording;
        navigationRecording = null;
        if (player != null) player.release();
    }

    private void openWorkerLink(Uri destination) {
        String scheme = destination.getScheme();
        if (scheme == null) return;
        Intent intent = switch (scheme) {
            case "tel" -> new Intent(Intent.ACTION_DIAL, destination);
            case "mailto" -> new Intent(Intent.ACTION_SENDTO, destination);
            case "geo", "https", "http" -> new Intent(Intent.ACTION_VIEW, destination)
                    .addCategory(Intent.CATEGORY_BROWSABLE);
            default -> null;
        };
        if (intent == null) return;
        try {
            startActivity(intent);
        } catch (ActivityNotFoundException missing) {
            android.widget.Toast.makeText(this, "No app can open this link.", android.widget.Toast.LENGTH_SHORT).show();
        }
    }

    private boolean showingPreview(WebView view) {
        Uri current = view.getUrl() == null ? null : Uri.parse(view.getUrl());
        return view == browser && ownOrigin(current) && isAppPath(current.getEncodedPath());
    }

    private void openCallout(WebView view, Uri destination) {
        if (!showingPreview(view) || PreviewCalloutActivity.capability(destination) == null) return;
        startActivity(new Intent(this, PreviewCalloutActivity.class).setData(destination));
    }

    private boolean isAppPath(String path) {
        String base = "/build/" + app;
        return path != null && (base.equals(path) || path.startsWith(base + "/"));
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        back();
    }

    private void back() {
        WebView active = browser;
        if (active == null || !showingPreview(active)) {
            finish();
            return;
        }
        active.evaluateJavascript(
                "window.dispatchEvent(new Event('nova-android-preview-back', {cancelable:true}))",
                unhandled -> {
                    if (browser != active || !"true".equals(unhandled)) return;
                    if (active.canGoBack()) active.goBack();
                    else finish();
                });
    }

    private static String challenge(String key) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(key.getBytes(StandardCharsets.US_ASCII));
            return Base64.encodeToString(digest, URL_ENCODING);
        } catch (NoSuchAlgorithmException failure) {
            throw new IllegalStateException(failure);
        }
    }

    private static boolean ownOrigin(Uri url) {
        return url != null && url.isHierarchical() && url.getUserInfo() == null
                && ORIGIN.getScheme().equals(url.getScheme())
                && ORIGIN.getHost().equals(url.getHost())
                && ORIGIN.getPort() == url.getPort();
    }

    private void status(String message) {
        TextView status = new TextView(this);
        status.setPadding(32, 32, 32, 32);
        status.setText(message);
        setContentView(status);
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putString("app", app);
        out.putString("worker", worker);
        out.putString("language", language);
        out.putString("installation", installation);
        out.putString("verifier", verifier);
        if (browser != null) {
            Bundle savedPage = new Bundle();
            browser.saveState(savedPage);
            out.putBundle("preview-page", savedPage);
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (chrome != null) chrome.receiveFileResult(requestCode, resultCode, data);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (chrome != null) chrome.receivePermissionResult(requestCode);
    }

    private void closeBrowser() {
        stopNavigationRecording();
        if (chrome != null) {
            chrome.close();
            chrome = null;
        }
        if (browser != null) {
            browser.destroy();
            browser = null;
        }
    }

    @Override
    protected void onDestroy() {
        connection.shutdownNow();
        closeBrowser();
        super.onDestroy();
    }
}
