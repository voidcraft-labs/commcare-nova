package app.commcare.nova.androidpreview;

import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.util.Base64;

import com.simprints.libsimprints.Constants;
import com.simprints.libsimprints.FingerIdentifier;
import com.simprints.libsimprints.Identification;
import com.simprints.libsimprints.Registration;

import org.commcare.commcaresupportlibrary.identity.IdentityResponseBuilder;
import org.commcare.commcaresupportlibrary.identity.model.IdentificationMatch;
import org.commcare.commcaresupportlibrary.identity.model.MatchResult;
import org.commcare.commcaresupportlibrary.identity.model.RegistrationResult;
import org.commcare.commcaresupportlibrary.identity.model.VerificationMatch;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/** Normalizes Android parcels before crossing the HTTPS transport. Parcel
 * classes and provider ordering come from the same APIs CommCare calls. */
final class CalloutCodec {
    private static final String PRIMARY = "odk_intent_data";
    private static final String BUNDLE = "odk_intent_bundle";
    private static final String COMPOUND_INCLUDE = "cc:compound_include";
    private static final String[] STARS = {"★", "★★", "★★★", "★★★★", "★★★★★"};

    private CalloutCodec() {}

    static Intent intent(JSONObject request) throws JSONException {
        Intent outgoing = new Intent(request.getString("action"));
        JSONArray extras = request.getJSONArray("extras");
        for (int index = 0; index < extras.length(); index++) {
            JSONArray pair = extras.getJSONArray(index);
            String name = pair.getString(0);
            Object value = pair.get(1);
            if (value instanceof Boolean && COMPOUND_INCLUDE.equals(name)
                    && "form".equals(request.getString("kind"))) {
                outgoing.putExtra(name, (Boolean) value);
            } else if (value instanceof String) {
                outgoing.putExtra(name, (String) value);
            } else {
                throw new JSONException("Invalid Android Intent argument");
            }
        }
        return outgoing;
    }

    static JSONObject responseSpec(JSONObject request) throws JSONException {
        JSONObject spec = new JSONObject().put("kind", request.getString("kind"))
                .put("responseKeys", request.getJSONArray("responseKeys"));
        if (request.has("captureKeys")) spec.put("captureKeys", request.getJSONArray("captureKeys"));
        return spec;
    }

    static JSONObject unavailable(String reason) throws JSONException {
        return new JSONObject().put("kind", "unavailable").put("reason", reason);
    }

    static JSONObject result(Context context, JSONObject request, Intent data) throws JSONException {
        data.setExtrasClassLoader(CalloutCodec.class.getClassLoader());
        return "case-list".equals(request.getString("kind"))
                ? list(request.getJSONArray("responseKeys"), data)
                : form(context, request, data);
    }

    private static JSONObject list(JSONArray responseKeys, Intent data) throws JSONException {
        JSONObject result = new JSONObject().put("kind", "case-list");
        if (data.hasExtra(PRIMARY)) {
            String primary = data.getStringExtra(PRIMARY);
            result.put("primary", nullable(primary));
            if (primary != null) return result;
            JSONArray extras = new JSONArray();
            for (int index = 0; index < responseKeys.length(); index++) {
                String key = responseKeys.getString(index);
                if (data.hasExtra(key)) {
                    extras.put(new JSONArray().put(key).put(nullable(data.getStringExtra(key))));
                }
            }
            return result.put("extras", extras);
        }
        if (data.hasExtra(IdentityResponseBuilder.IDENTIFICATION)) {
            JSONArray matches = new JSONArray();
            for (IdentificationMatch match : identityMatches(data)) {
                String strength = match.getMatchResult().getStrength().name().toLowerCase(Locale.ROOT);
                matches.put(listMatch(match.getGuid(), strengthText(strength)));
            }
            return result.put("matches", matches);
        }
        if (data.hasExtra(Constants.SIMPRINTS_IDENTIFICATIONS)) {
            ArrayList<Identification> matches = data.getParcelableArrayListExtra(Constants.SIMPRINTS_IDENTIFICATIONS);
            if (matches == null) return unavailable("unreadable");
            Collections.sort(matches);
            JSONArray ordered = new JSONArray();
            for (Identification match : matches) {
                String strength = switch (match.getTier()) {
                    case TIER_1 -> STARS[4];
                    case TIER_2 -> STARS[3];
                    case TIER_3 -> STARS[2];
                    case TIER_4 -> STARS[1];
                    case TIER_5 -> STARS[0];
                    default -> "?";
                };
                ordered.put(listMatch(match.getGuid(), strength));
            }
            return result.put("matches", ordered);
        }
        return unavailable("unreadable");
    }

    private static JSONObject form(Context context, JSONObject request, Intent data) throws JSONException {
        JSONObject result = new JSONObject().put("kind", "form");
        if (data.hasExtra(IdentityResponseBuilder.REGISTRATION)) {
            RegistrationResult registration = data.getParcelableExtra(IdentityResponseBuilder.REGISTRATION);
            if (registration == null) return unavailable("unreadable");
            JSONArray templates = new JSONArray();
            for (var template : registration.getTemplates().entrySet()) {
                templates.put(template(template.getKey().getCalloutResponseKey(), template.getValue()));
            }
            return result.put("registration", registration(registration.getGuid(), templates));
        }
        if (data.hasExtra(IdentityResponseBuilder.VERIFICATION)) {
            VerificationMatch match = data.getParcelableExtra(IdentityResponseBuilder.VERIFICATION);
            return match == null ? unavailable("unreadable")
                    : result.put("verification", formMatch(match.getGuid(), match.getMatchResult()));
        }
        if (data.hasExtra(IdentityResponseBuilder.IDENTIFICATION)) {
            JSONArray matches = new JSONArray();
            for (IdentificationMatch match : identityMatches(data)) {
                matches.put(formMatch(match.getGuid(), match.getMatchResult()));
            }
            return result.put("identification", matches);
        }
        if (data.hasExtra(Constants.SIMPRINTS_REGISTRATION)) {
            Registration registration = data.getParcelableExtra(Constants.SIMPRINTS_REGISTRATION);
            if (registration == null) return unavailable("unreadable");
            JSONArray templates = new JSONArray();
            for (FingerIdentifier finger : FingerIdentifier.values()) {
                templates.put(template(finger.toString(), registration.getTemplate(finger)));
            }
            return result.put("simprintsRegistration", registration(registration.getGuid(), templates));
        }
        if (data.hasExtra(PRIMARY)) result.put("primary", nullable(data.getStringExtra(PRIMARY)));
        Bundle grouped = data.getBundleExtra(BUNDLE);
        Bundle extras = grouped == null ? data.getExtras() : grouped;
        if (extras == null) return result;
        Set<String> captureKeys = new HashSet<>();
        JSONArray captures = request.getJSONArray("captureKeys");
        for (int index = 0; index < captures.length(); index++) {
            captureKeys.add(captures.getString(index));
        }
        JSONArray named = new JSONArray();
        JSONArray keys = request.getJSONArray("responseKeys");
        for (int index = 0; index < keys.length(); index++) {
            String key = keys.getString(index);
            if (!extras.containsKey(key)) continue;
            String value = extras.getString(key);
            JSONObject answer = new JSONObject().put("name", key).put("value", nullable(value));
            if (captureKeys.contains(key) && value != null && !value.isEmpty()) {
                JSONObject capture = capture(context, value);
                if (capture != null) answer.put("capture", capture);
            }
            named.put(answer);
        }
        return result.put(grouped == null ? "extras" : "bundle", named);
    }

    private static ArrayList<IdentificationMatch> identityMatches(Intent data) throws JSONException {
        ArrayList<IdentificationMatch> matches = data.getParcelableArrayListExtra(IdentityResponseBuilder.IDENTIFICATION);
        if (matches == null) throw new JSONException("Invalid Android identification response");
        Collections.sort(matches);
        return matches;
    }

    private static JSONObject listMatch(String guid, String strength) throws JSONException {
        return new JSONObject().put("key", guid).put("strength", strength);
    }

    private static JSONObject formMatch(String guid, MatchResult match) throws JSONException {
        return new JSONObject().put("guid", guid)
                .put("confidence", match.getConfidence())
                .put("strength", match.getStrength().name().toLowerCase(Locale.ROOT));
    }

    private static String strengthText(String strength) {
        return switch (strength) {
            case "five_stars" -> STARS[4];
            case "four_stars" -> STARS[3];
            case "three_stars" -> STARS[2];
            case "two_stars" -> STARS[1];
            case "one_star" -> STARS[0];
            default -> "?";
        };
    }

    private static JSONObject registration(String guid, JSONArray templates) throws JSONException {
        return new JSONObject().put("guid", nullable(guid)).put("templates", templates);
    }

    private static JSONObject template(String name, byte[] bytes) throws JSONException {
        return new JSONObject().put("name", name)
                .put("base64", bytes == null ? "" : Base64.encodeToString(bytes, Base64.NO_WRAP));
    }

    private static JSONObject capture(Context context, String value) throws JSONException {
        Uri uri = Uri.parse(value);
        if (!"content".equals(uri.getScheme())) return null;
        var resolver = context.getContentResolver();
        String name = "android-capture";
        try (Cursor cursor = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst() && !cursor.isNull(0)) name = cursor.getString(0);
        } catch (SecurityException noMetadata) {
            // The provider can grant a stream without offering metadata.
        }
        try (InputStream stream = resolver.openInputStream(uri)) {
            if (stream == null) return null;
            String mime = resolver.getType(uri);
            return new JSONObject().put("name", name).put("mime", mime == null ? "" : mime)
                    .put("base64", Base64.encodeToString(read(stream, 1024 * 1024), Base64.NO_WRAP));
        } catch (IOException | SecurityException unreadable) {
            return null;
        }
    }

    private static Object nullable(String value) {
        return value == null ? JSONObject.NULL : value;
    }

    static byte[] read(InputStream stream, int limit) throws IOException {
        var result = new ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int length;
        while ((length = stream.read(chunk)) != -1) {
            if (length > limit - result.size()) throw new IOException("Android value is too large");
            result.write(chunk, 0, length);
        }
        return result.toByteArray();
    }
}
