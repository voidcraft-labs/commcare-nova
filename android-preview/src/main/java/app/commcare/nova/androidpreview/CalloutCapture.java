package app.commcare.nova.androidpreview;

import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.Environment;
import android.provider.OpenableColumns;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLConnection;
import java.util.Iterator;

/** Resolves a readable Android result and streams it through Nova's ordinary
 * capture upload. The device response carries only the staged reference. */
final class CalloutCapture {
    // FormUploadUtil.MAX_BYTES in the pinned CommCare Android runtime.
    private static final int MAX_BYTES = 15 * 1024 * 1024 - 1024;

    interface DeviceRequest {
        String post(JSONObject body, int expected) throws Exception;
    }

    private CalloutCapture() {}

    static JSONArray upload(Context context, JSONArray targets, String source,
                            DeviceRequest device) throws Exception {
        File temporary = File.createTempFile("nova-callout-", ".capture", context.getCacheDir());
        try {
            Source file = copySource(context, source, temporary);
            if (file == null) return new JSONArray();
            JSONArray staged = new JSONArray();
            for (int index = 0; index < targets.length(); index++) {
                JSONObject target = targets.getJSONObject(index);
                JSONObject upload = new JSONObject(device.post(new JSONObject()
                        .put("operation", "prepare-upload")
                        .put("target", target)
                        .put("file", new JSONObject()
                                .put("filename", file.name)
                                .put("sizeBytes", file.bytes)
                                .put("contentType", file.mime)), 200));
                putBytes(upload, temporary, file.bytes);
                JSONObject confirmed = new JSONObject(device.post(new JSONObject()
                        .put("operation", "confirm-upload")
                        .put("attachmentId", upload.getString("attachmentId")), 200));
                staged.put(new JSONObject(target.toString()).put("attachment", confirmed));
            }
            return staged;
        } finally {
            temporary.delete();
        }
    }

    private static Source copySource(Context context, String source, File temporary) {
        try {
            Uri uri = Uri.parse(source);
            if ("content".equals(uri.getScheme())) {
                var resolver = context.getContentResolver();
                String name = uri.getLastPathSegment();
                try (Cursor cursor = resolver.query(uri, new String[] {OpenableColumns.DISPLAY_NAME},
                        null, null, null)) {
                    int field = cursor == null ? -1 : cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    if (cursor != null && field >= 0 && cursor.moveToFirst()) name = cursor.getString(field);
                }
                String mime = resolver.getType(uri);
                return spool(resolver.openInputStream(uri), name, mime, temporary);
            }
            // Intake of a plain path uses Android's shared storage permissions.
            // An external Intent cannot ask the companion to read its own files.
            File file = new File(source).getCanonicalFile();
            File external = Environment.getExternalStorageDirectory().getCanonicalFile();
            if (!file.getPath().startsWith(external.getPath() + File.separator)
                    || !file.isFile() || !file.canRead()) return null;
            return spool(new FileInputStream(file), file.getName(), null, temporary);
        } catch (IOException | SecurityException inaccessible) {
            return null;
        }
    }

    private static Source spool(InputStream input, String name, String mime, File temporary)
            throws IOException {
        if (input == null) return null;
        try (InputStream stream = input; OutputStream output = new FileOutputStream(temporary)) {
            long bytes = copy(stream, output, MAX_BYTES);
            if (bytes == 0) return null;
            if (name == null || name.isEmpty()) name = "attachment";
            if (mime == null) mime = URLConnection.guessContentTypeFromName(name);
            return new Source(name, mime == null ? "" : mime, bytes);
        }
    }

    private static void putBytes(JSONObject upload, File file, long size) throws Exception {
        URL url = new URL(new URL(BuildConfig.NOVA_ORIGIN), upload.getString("uploadUrl"));
        if (!"https".equals(url.getProtocol())
                && !(BuildConfig.DEBUG && "http".equals(url.getProtocol()))) {
            throw new IOException("Upload needs a secure connection");
        }
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        try {
            connection.setConnectTimeout(10_000);
            connection.setReadTimeout(30_000);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestMethod("PUT");
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", upload.getString("uploadContentType"));
            JSONObject headers = upload.getJSONObject("uploadHeaders");
            Iterator<String> keys = headers.keys();
            while (keys.hasNext()) {
                String name = keys.next();
                connection.setRequestProperty(name, headers.getString(name));
            }
            connection.setFixedLengthStreamingMode(size);
            try (InputStream input = new FileInputStream(file); OutputStream output = connection.getOutputStream()) {
                if (copy(input, output, size) != size) throw new IOException("Incomplete Android capture");
            }
            int result = connection.getResponseCode();
            if (result < 200 || result >= 300) throw new IOException("Android capture could not be uploaded");
        } finally {
            connection.disconnect();
        }
    }

    private static long copy(InputStream input, OutputStream output, long maximum) throws IOException {
        byte[] buffer = new byte[8192];
        long size = 0;
        int count;
        while ((count = input.read(buffer)) != -1) {
            if (maximum - size < count) throw new IOException("Android capture exceeds the attachment limit");
            output.write(buffer, 0, count);
            size += count;
        }
        return size;
    }

    private static final class Source {
        final String name;
        final String mime;
        final long bytes;

        Source(String name, String mime, long bytes) {
            this.name = name;
            this.mime = mime;
            this.bytes = bytes;
        }
    }
}
