package app.commcare.nova.androidpreview;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.util.Log;
import android.widget.TextView;

import org.json.JSONObject;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class PreviewCalloutActivity extends Activity {
    private static final int CALLOUT = 1;
    private static final String RESPONSE_SPEC = "response-spec";
    private static final String REPLY_CAPABILITY = "reply-capability";
    private static final String LAUNCH_PATH = "/android-preview/open";
    private static final String DEVICE_PATH = "/api/android-preview/device";
    private static final int BODY_LIMIT = 2 * 1024 * 1024;
    private final ExecutorService network = Executors.newSingleThreadExecutor();
    private TextView status;
    private JSONObject request;
    private String reply;

    @Override
    protected void onCreate(Bundle savedInstance) {
        super.onCreate(savedInstance);
        status = new TextView(this);
        status.setPadding(32, 32, 32, 32);
        status.setText("Opening the Android app for Nova Preview.");
        setContentView(status);
        if (savedInstance != null) {
            String responseSpec = savedInstance.getString(RESPONSE_SPEC);
            String completion = savedInstance.getString(REPLY_CAPABILITY);
            if (responseSpec != null && completion != null) {
                try {
                    request = new JSONObject(responseSpec);
                    reply = completion;
                    return;
                } catch (org.json.JSONException invalid) {
                    request = null;
                }
            }
            status.setText("Return to Nova to open the Android app again.");
            return;
        }
        Uri launch = getIntent().getData();
        String claim = capability(launch);
        if (claim == null) {
            status.setText("Open this device from a running Android Preview in Nova.");
            return;
        }
        // Drop the incoming fragment before starting another app.
        getIntent().setData(null);
        network.execute(() -> claimAndOpen(claim));
    }

    static String capability(Uri launch) {
        if (launch == null || !launch.isHierarchical()) return null;
        Uri origin = Uri.parse(BuildConfig.NOVA_ORIGIN);
        if (!origin.getScheme().equals(launch.getScheme())
                || !origin.getHost().equals(launch.getHost())
                || origin.getPort() != launch.getPort()
                || launch.getUserInfo() != null
                || launch.getQuery() != null
                || !LAUNCH_PATH.equals(launch.getEncodedPath())) return null;
        String fragment = launch.getEncodedFragment();
        return fragment != null && fragment.matches("[A-Za-z0-9_-]{43}") ? fragment : null;
    }

    private void claimAndOpen(String claim) {
        try {
            JSONObject claimed = new JSONObject(post(claim, new JSONObject().put("operation", "claim"), 200));
            JSONObject nextRequest = claimed.getJSONObject("request");
            String completion = claimed.getString("reply");
            if (nextRequest.getInt("protocol") != 1) throw new IllegalArgumentException("Unsupported version");
            Intent intent = CalloutCodec.intent(nextRequest);
            JSONObject responseSpec = CalloutCodec.responseSpec(nextRequest);
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                request = responseSpec;
                reply = completion;
                try {
                    startActivityForResult(intent, CALLOUT);
                } catch (ActivityNotFoundException missing) {
                    sendResult("not-installed", null);
                } catch (SecurityException inaccessible) {
                    sendResult("unreadable", null);
                }
            });
        } catch (Exception failure) {
            showStatus("This request could not be opened. Return to Nova and try again.");
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (request != null && reply != null) {
            // Keep only the information needed to receive the result after
            // Android recreates this Activity. The capability still expires
            // at Nova and cannot be used by an unrelated Preview.
            outState.putString(RESPONSE_SPEC, request.toString());
            outState.putString(REPLY_CAPABILITY, reply);
        }
    }

    @Override
    protected void onActivityResult(int code, int outcome, Intent data) {
        super.onActivityResult(code, outcome, data);
        if (code == CALLOUT && reply != null) {
            sendResult(unavailableReason(request, outcome, data), data);
        }
    }

    /**
     * Why the reply answers nothing, or null where Nova reads it. CommCare's
     * form entry cancels a question's callout only on RESULT_CANCELED and reads
     * the reply for every other code (FormEntryActivity.onActivityResultSessionSafe),
     * and a reply with no Intent is one it cannot process
     * (IntentCallout.processResponse). A case list reads a reply only on
     * RESULT_OK (EntitySelectActivity.processCalloutResult).
     */
    static String unavailableReason(JSONObject launched, int outcome, Intent data) {
        boolean form = launched != null && "form".equals(launched.optString("kind"));
        if (form ? outcome == RESULT_CANCELED : outcome != RESULT_OK) return "cancelled";
        return data == null ? (form ? "unreadable" : "cancelled") : null;
    }

    private void sendResult(String reason, Intent data) {
        String completion = reply;
        JSONObject launched = request;
        reply = null;
        request = null;
        if (completion == null || launched == null) return;
        network.execute(() -> {
            try {
                JSONObject result;
                try {
                    result = reason == null
                            ? CalloutCodec.result(launched, data, (targets, source) ->
                                    CalloutCapture.upload(this, targets, source,
                                            (body, expected) -> post(completion, body, expected)))
                            : CalloutCodec.unavailable(reason);
                } catch (RuntimeException | org.json.JSONException badResponse) {
                    result = CalloutCodec.unavailable("unreadable");
                }
                post(completion, new JSONObject().put("operation", "reply").put("result", result), 204);
                runOnUiThread(this::finish);
            } catch (Exception failure) {
                showStatus("The result could not reach Nova. Return to Preview and try again.");
            }
        });
    }

    private void showStatus(String message) {
        runOnUiThread(() -> {
            if (!isFinishing() && !isDestroyed()) status.setText(message);
        });
    }

    private String post(String capability, JSONObject body, int expected) throws Exception {
        URL endpoint = new URL(BuildConfig.NOVA_ORIGIN + DEVICE_PATH);
        HttpURLConnection connection = (HttpURLConnection) endpoint.openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(10_000);
            connection.setReadTimeout(15_000);
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setRequestProperty("Authorization", "Bearer " + capability);
            connection.setRequestProperty("Content-Type", "application/json");
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            if (bytes.length > BODY_LIMIT) throw new IllegalArgumentException("Android response too large");
            connection.setFixedLengthStreamingMode(bytes.length);
            try (var output = connection.getOutputStream()) {
                output.write(bytes);
            }
			int statusCode = connection.getResponseCode();
			if (statusCode != expected) {
				if (BuildConfig.DEBUG) Log.w("NovaPreviewCallout", "Device request returned " + statusCode);
				throw new java.io.IOException("Android handoff failed");
			}
            if (expected == 204) return "";
            try (InputStream stream = connection.getInputStream()) {
                return new String(CalloutCodec.read(stream, BODY_LIMIT), StandardCharsets.UTF_8);
            }
        } finally {
            connection.disconnect();
        }
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        network.shutdown();
    }
}
