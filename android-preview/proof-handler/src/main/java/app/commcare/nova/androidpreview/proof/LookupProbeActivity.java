package app.commcare.nova.androidpreview.proof;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;

import org.commcare.commcaresupportlibrary.identity.IdentityResponseBuilder;
import org.commcare.commcaresupportlibrary.identity.model.IdentificationMatch;
import org.commcare.commcaresupportlibrary.identity.model.MatchResult;
import org.commcare.commcaresupportlibrary.identity.model.MatchStrength;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;

/** Test APK only. Returns synthetic answers through Android's standard
 * external Activity result contract and actual identity Parcelable classes. */
public final class LookupProbeActivity extends Activity {
    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        try (var input = openFileInput("lookup-result.json")) {
            if (!"Visit".equals(getIntent().getStringExtra("purpose"))) {
                throw new IllegalStateException("The committed lookup argument did not reach the external app");
            }
            var buffer = new ByteArrayOutputStream();
            byte[] chunk = new byte[4096];
            int length;
            while ((length = input.read(chunk)) != -1) buffer.write(chunk, 0, length);
            JSONObject selected = new JSONObject(new String(buffer.toByteArray(), StandardCharsets.UTF_8));
            Intent response;
            if (selected.has("barcode")) {
                response = new Intent().putExtra("odk_intent_data", (String) null)
                        .putExtra("barcode", selected.getString("barcode"));
            } else {
                var matches = new ArrayList<IdentificationMatch>();
                var keys = selected.optJSONArray("keys");
                for (int index = 0; keys != null && index < keys.length(); index++) {
                    matches.add(new IdentificationMatch(
                            keys.getString(index), new MatchResult(99 - index, MatchStrength.FIVE_STARS)));
                }
                if (selected.has("caseId")) matches.add(new IdentificationMatch(
                        selected.getString("caseId"), new MatchResult(99, MatchStrength.FIVE_STARS)));
                response = IdentityResponseBuilder.identificationResponse(matches).build();
            }
            if (selected.has("cancelReceipt")) {
                // Return data with the cancellation so accepting the barcode is observable.
                // A missing or crashed Activity can also look like cancellation to its caller.
                setResult(Activity.RESULT_CANCELED, response);
                try (var receipt = openFileOutput("lookup-cancelled.txt", MODE_PRIVATE)) {
                    receipt.write(selected.getString("cancelReceipt").getBytes(StandardCharsets.UTF_8));
                }
            } else {
                setResult(Activity.RESULT_OK, response);
            }
        } catch (Exception failure) {
            setResult(Activity.RESULT_CANCELED);
            throw new IllegalStateException("Cannot return the synthetic lookup result", failure);
        } finally {
            finish();
        }
    }
}
