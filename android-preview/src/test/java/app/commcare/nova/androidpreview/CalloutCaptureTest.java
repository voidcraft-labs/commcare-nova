package app.commcare.nova.androidpreview;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowContentResolver;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class CalloutCaptureTest {
    @Test
    public void streamsTwoMegabytesFromTheAndroidProviderWithoutPuttingBytesInTheReply() throws Exception {
        int bytes = 2 * 1024 * 1024;
        Context context = RuntimeEnvironment.getApplication();
        File source = File.createTempFile("proof-callout-", ".jpg", context.getCacheDir());
        try (var output = new FileOutputStream(source)) {
            byte[] block = new byte[8192];
            for (int sent = 0; sent < bytes; sent += block.length) output.write(block);
        }
        ShadowContentResolver.registerProviderInternal("nova.proof.capture", new TestProvider(source));

        MockWebServer server = new MockWebServer();
        server.enqueue(new MockResponse().setResponseCode(204));
        server.start();
        JSONObject target = new JSONObject().put("name", "photo").put("fieldUuid", "question")
                .put("instancePath", "/data/visits[2]/photo");
        try {
            JSONArray uploaded = CalloutCapture.upload(context, new JSONArray().put(target),
                    "content://nova.proof.capture/photo", (body, expected) -> {
                        assertEquals(200, expected);
                        if ("prepare-upload".equals(body.getString("operation"))) {
                            assertEquals(target.toString(), body.getJSONObject("target").toString());
                            assertEquals(bytes, body.getJSONObject("file").getInt("sizeBytes"));
                            assertEquals("existing.jpg", body.getJSONObject("file").getString("filename"));
                            return new JSONObject().put("attachmentId", "staged-photo")
                                    .put("uploadUrl", server.url("/attachment").toString())
                                    .put("uploadContentType", "image/jpeg").put("uploadHeaders", new JSONObject())
                                    .toString();
                        }
                        assertEquals("confirm-upload", body.getString("operation"));
                        assertEquals("staged-photo", body.getString("attachmentId"));
                        RecordedRequest received = server.takeRequest(5, TimeUnit.SECONDS);
                        assertNotNull(received);
                        assertEquals("PUT", received.getMethod());
                        assertEquals("image/jpeg", received.getHeader("Content-Type"));
                        assertEquals(bytes, received.getBodySize());
                        return new JSONObject().put("attachmentId", "staged-photo").toString();
                    });
            assertEquals("staged-photo", uploaded.getJSONObject(0).getJSONObject("attachment")
                    .getString("attachmentId"));
            assertFalse(uploaded.toString().contains("base64"));
        } finally {
            server.close();
            source.delete();
        }
    }

    private static final class TestProvider extends ContentProvider {
        private final File file;

        TestProvider(File file) { this.file = file; }
        @Override public boolean onCreate() { return true; }
        @Override public String getType(Uri uri) { return "image/jpeg"; }
        @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
        @Override public int delete(Uri uri, String selection, String[] args) { throw new UnsupportedOperationException(); }
        @Override public int update(Uri uri, ContentValues values, String selection, String[] args) { throw new UnsupportedOperationException(); }
        @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String order) {
            MatrixCursor result = new MatrixCursor(new String[] {OpenableColumns.DISPLAY_NAME});
            result.addRow(new Object[] {"existing.jpg"});
            return result;
        }
        @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
            return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
        }
    }
}
