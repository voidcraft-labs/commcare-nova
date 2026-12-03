package app.commcare.nova.androidpreview;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class CalloutCodecTest {
    @Test
    public void checksAndroidLinkAgainstTheConfiguredOrigin() {
        String claim = "0123456789abcde0123456789abcde0123456789abc";
        assertEquals(claim, PreviewCalloutActivity.capability(
                Uri.parse(BuildConfig.NOVA_ORIGIN + "/android-preview/open#" + claim)));
        assertNull(PreviewCalloutActivity.capability(
                Uri.parse("https://example.invalid/android-preview/open#" + claim)));
        assertNull(PreviewCalloutActivity.capability(
                Uri.parse(BuildConfig.NOVA_ORIGIN + "/android-preview/open?claim=" + claim)));
        assertNull(PreviewCalloutActivity.capability(
                Uri.parse(BuildConfig.NOVA_ORIGIN + "/android-preview/other#" + claim)));
    }

    @Test
    public void preservesPresenceAndOrderedPlainLookupResults() throws Exception {
        JSONObject request = new JSONObject().put("kind", "case-list")
                .put("responseKeys", new JSONArray().put("first").put("second"));
        Intent data = new Intent().putExtra("odk_intent_data", (String) null)
                .putExtra("second", "  as sent  ").putExtra("first", (String) null);
        JSONObject result = CalloutCodec.result(RuntimeEnvironment.getApplication(), request, data);
        assertTrue(result.has("primary"));
        assertTrue(result.isNull("primary"));
        assertEquals("first", result.getJSONArray("extras").getJSONArray(0).getString(0));
        assertEquals("  as sent  ", result.getJSONArray("extras").getJSONArray(1).getString(1));

        data.removeExtra("odk_intent_data");
        assertEquals("unreadable", CalloutCodec.result(RuntimeEnvironment.getApplication(), request, data)
                .getString("reason"));
    }

    @Test
    public void usesTheFormBundleAndSendsOnlyTheMappedValues() throws Exception {
        JSONObject request = new JSONObject().put("kind", "form").put("action", "org.nova.proof.COLLECT")
                .put("extras", new JSONArray().put(new JSONArray().put("cc:compound_include").put(true)))
                .put("responseKeys", new JSONArray().put("accepted"))
                .put("captureKeys", new JSONArray());
        Intent launch = CalloutCodec.intent(request);
        assertEquals("org.nova.proof.COLLECT", launch.getAction());
        assertTrue(launch.getBooleanExtra("cc:compound_include", false));
        Bundle bundle = new Bundle();
        bundle.putString("accepted", "bundle value");
        bundle.putString("private", "not requested");
        Intent returned = new Intent().putExtra("accepted", "top-level value")
                .putExtra("odk_intent_bundle", bundle).putExtra("odk_intent_data", "filled");
        JSONObject result = CalloutCodec.result(RuntimeEnvironment.getApplication(), request, returned);
        assertEquals("filled", result.getString("primary"));
        assertFalse(result.has("extras"));
        assertEquals(1, result.getJSONArray("bundle").length());
        assertEquals("bundle value", result.getJSONArray("bundle").getJSONObject(0).getString("value"));
    }
}
