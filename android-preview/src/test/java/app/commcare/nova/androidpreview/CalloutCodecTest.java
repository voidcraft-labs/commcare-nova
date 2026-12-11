package app.commcare.nova.androidpreview;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;

import org.commcare.commcaresupportlibrary.identity.BiometricIdentifier;
import org.commcare.commcaresupportlibrary.identity.IdentityResponseBuilder;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

import java.util.Map;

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
    public void readsAFormReplyForEveryResultButCancelled() throws Exception {
        JSONObject form = new JSONObject().put("kind", "form");
        JSONObject list = new JSONObject().put("kind", "case-list");
        Intent reply = new Intent().putExtra("odk_intent_data", "kept");
        assertNull(PreviewCalloutActivity.unavailableReason(form, Activity.RESULT_OK, reply));
        assertNull(PreviewCalloutActivity.unavailableReason(form, Activity.RESULT_FIRST_USER, reply));
        assertEquals("cancelled",
                PreviewCalloutActivity.unavailableReason(form, Activity.RESULT_CANCELED, reply));
        assertEquals("unreadable",
                PreviewCalloutActivity.unavailableReason(form, Activity.RESULT_OK, null));
        assertEquals("unreadable",
                PreviewCalloutActivity.unavailableReason(form, Activity.RESULT_FIRST_USER, null));
        assertNull(PreviewCalloutActivity.unavailableReason(list, Activity.RESULT_OK, reply));
        assertEquals("cancelled",
                PreviewCalloutActivity.unavailableReason(list, Activity.RESULT_FIRST_USER, reply));
        assertEquals("cancelled",
                PreviewCalloutActivity.unavailableReason(list, Activity.RESULT_OK, null));
    }

    @Test
    public void preservesPresenceAndOrderedPlainLookupResults() throws Exception {
        JSONObject request = new JSONObject().put("kind", "case-list")
                .put("responseKeys", new JSONArray().put("first").put("second"));
        Intent data = new Intent().putExtra("odk_intent_data", (String) null)
                .putExtra("second", "  as sent  ").putExtra("first", (String) null);
        JSONObject result = CalloutCodec.result(request, data, (targets, source) -> new JSONArray());
        assertTrue(result.has("primary"));
        assertTrue(result.isNull("primary"));
        assertEquals("first", result.getJSONArray("extras").getJSONArray(0).getString(0));
        assertEquals("  as sent  ", result.getJSONArray("extras").getJSONArray(1).getString(1));

        data.removeExtra("odk_intent_data");
        assertEquals("unreadable", CalloutCodec.result(request, data, (targets, source) -> new JSONArray())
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
        JSONObject result = CalloutCodec.result(request, returned, (targets, source) -> new JSONArray());
        assertEquals("filled", result.getString("primary"));
        assertFalse(result.has("extras"));
        assertEquals(1, result.getJSONArray("bundle").length());
        assertEquals("bundle value", result.getJSONArray("bundle").getJSONObject(0).getString("value"));
    }

    @Test
    public void keepsUnmappedEnrollmentDataOnTheDevice() throws Exception {
        JSONObject request = new JSONObject().put("kind", "form")
                .put("responseKeys", new JSONArray().put("right_thumb_template"))
                .put("captureKeys", new JSONArray());
        Intent returned = IdentityResponseBuilder.registrationResponse("unmapped-guid", Map.of(
                BiometricIdentifier.RIGHT_THUMB, new byte[] {1},
                BiometricIdentifier.LEFT_THUMB, new byte[] {2})).build();
        JSONObject result = CalloutCodec.result(request, returned, (targets, source) -> new JSONArray());
        JSONObject identity = result.getJSONObject("identity");
        assertTrue(identity.getBoolean("success"));
        JSONArray writes = identity.getJSONArray("writes");
        assertEquals(2, writes.length());
        assertEquals("right_thumb_template", writes.getJSONObject(0).getString("name"));
        assertEquals("AQ==\n", writes.getJSONObject(0).getString("value"));
        assertEquals("partial", writes.getJSONObject(1).getString("outcome"));
        assertFalse(result.toString().contains("unmapped-guid"));
        assertFalse(result.toString().contains("left_thumb_template"));
    }

}
