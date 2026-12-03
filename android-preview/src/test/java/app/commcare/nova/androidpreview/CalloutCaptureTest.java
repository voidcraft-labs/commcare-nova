package app.commcare.nova.androidpreview;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;


import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowContentResolver;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;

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
        TestProvider provider = new TestProvider(source);
        ProviderInfo providerInfo = new ProviderInfo();
        providerInfo.authority = "nova.proof.capture";
        providerInfo.exported = true;
        provider.attachInfo(context, providerInfo);
        ShadowContentResolver.registerProviderInternal(providerInfo.authority, provider);

        JSONObject target = new JSONObject().put("name", "photo").put("fieldUuid", "question")
                .put("instancePath", "/data/visits[2]/photo");
        var acceptor = Executors.newSingleThreadExecutor();
        try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            server.setSoTimeout(10_000);
            var received = acceptor.submit(() -> receive(server));
            JSONArray uploaded = CalloutCapture.upload(context, new JSONArray().put(target),
                    "content://nova.proof.capture/photo", (body, expected) -> {
                        assertEquals(200, expected);
                        if ("prepare-upload".equals(body.getString("operation"))) {
                            assertEquals(target.toString(), body.getJSONObject("target").toString());
                            assertEquals(bytes, body.getJSONObject("file").getInt("sizeBytes"));
                            assertEquals("existing.jpg", body.getJSONObject("file").getString("filename"));
                            return new JSONObject().put("attachmentId", "staged-photo")
                                    .put("uploadUrl", "http://127.0.0.1:" + server.getLocalPort() + "/attachment")
                                    .put("uploadContentType", "image/jpeg").put("uploadHeaders", new JSONObject())
                                    .toString();
                        }
                        assertEquals("confirm-upload", body.getString("operation"));
                        assertEquals("staged-photo", body.getString("attachmentId"));
                        assertEquals(bytes, received.get(5, TimeUnit.SECONDS).longValue());
                        return new JSONObject().put("attachmentId", "staged-photo").toString();
                    });
            assertEquals("staged-photo", uploaded.getJSONObject(0).getJSONObject("attachment")
                    .getString("attachmentId"));
            assertFalse(uploaded.toString().contains("base64"));
        } finally {
            acceptor.shutdownNow();
            if (!acceptor.awaitTermination(10, TimeUnit.SECONDS)) throw new IOException("test receiver did not stop");
            source.delete();
        }
    }

    private static long receive(ServerSocket server) throws Exception {
        try (var socket = server.accept()) {
            socket.setSoTimeout(10_000);
            try (var input = new BufferedInputStream(socket.getInputStream())) {
                assertEquals("PUT /attachment HTTP/1.1", readLine(input));
                int length = -1;
                String mime = null;
                String header;
                while (!(header = readLine(input)).isEmpty()) {
                    int delimiter = header.indexOf(':');
                    String name = header.substring(0, delimiter);
                    String value = header.substring(delimiter + 1).trim();
                    if ("Content-Length".equalsIgnoreCase(name)) length = Integer.parseInt(value);
                    if ("Content-Type".equalsIgnoreCase(name)) mime = value;
                }
                assertEquals("image/jpeg", mime);
                if (length < 0) throw new IOException("test upload did not supply a length");
                byte[] buffer = new byte[8192];
                int received = 0;
                while (received < length) {
                    int read = input.read(buffer, 0, Math.min(buffer.length, length - received));
                    if (read < 0) throw new IOException("test upload did not finish");
                    received += read;
                }
                socket.getOutputStream().write("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n"
                        .getBytes(StandardCharsets.US_ASCII));
                socket.getOutputStream().flush();
                return received;
            }
        }
    }

    private static String readLine(InputStream input) throws IOException {
        StringBuilder line = new StringBuilder();
        int part;
        while ((part = input.read()) != -1) {
            if (part == '\n') return line.toString();
            if (part != '\r') line.append((char) part);
        }
        throw new IOException("test upload ended inside its headers");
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
