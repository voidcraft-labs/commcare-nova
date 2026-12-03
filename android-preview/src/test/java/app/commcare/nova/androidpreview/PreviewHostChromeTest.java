package app.commcare.nova.androidpreview;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.provider.MediaStore;
import android.webkit.WebChromeClient;
import android.webkit.WebView;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

import java.nio.charset.StandardCharsets;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public final class PreviewHostChromeTest {
    @Test
    public void capturesAnImageOrVideoIntoTheFileThatTheSignedFormReceives() throws Exception {
        byte[] bytes = "synthetic captured file".getBytes(StandardCharsets.UTF_8);
        var controller = Robolectric.buildActivity(Activity.class).setup();
        try {
            Activity activity = controller.get();
            shadowOf(activity.getApplication()).grantPermissions(Manifest.permission.CAMERA);
            WebView web = new WebView(activity);
            web.loadUrl("https://commcare.app/build/proof");
            PreviewHostChrome chrome = new PreviewHostChrome(
                    activity, uri -> "commcare.app".equals(uri.getHost()));
            try {
                assertCapture(activity, chrome, web, "image/*", MediaStore.ACTION_IMAGE_CAPTURE, bytes);
                assertCapture(activity, chrome, web, "video/*", MediaStore.ACTION_VIDEO_CAPTURE, bytes);
            } finally {
                chrome.close();
                web.destroy();
            }
        } finally {
            controller.pause().stop().destroy();
        }
    }

    private static void assertCapture(
            Activity activity, PreviewHostChrome chrome, WebView web, String mime, String action, byte[] bytes
    ) throws Exception {
        AtomicReference<Uri[]> selected = new AtomicReference<>();
        assertTrue(chrome.onShowFileChooser(web, selected::set, new CaptureParams(mime)));
        var nativeCapture = shadowOf(activity).getNextStartedActivityForResult();
        assertNotNull(nativeCapture);
        assertEquals(action, nativeCapture.intent.getAction());
        Uri uri = nativeCapture.intent.getParcelableExtra(MediaStore.EXTRA_OUTPUT);
        assertNotNull(uri);
        assertEquals("content", uri.getScheme());
        try (var stream = Objects.requireNonNull(activity.getContentResolver().openOutputStream(uri))) {
            stream.write(bytes);
        }
        chrome.receiveFileResult(nativeCapture.requestCode, Activity.RESULT_OK, null);
        assertArrayEquals(new Uri[] { uri }, selected.get());
        try (var stream = Objects.requireNonNull(activity.getContentResolver().openInputStream(uri))) {
            assertArrayEquals(bytes, stream.readAllBytes());
        }
    }

    private static final class CaptureParams extends WebChromeClient.FileChooserParams {
        private final String mime;

        private CaptureParams(String mime) {
            this.mime = mime;
        }

        @Override public int getMode() { return MODE_OPEN; }
        @Override public String[] getAcceptTypes() { return new String[] { mime }; }
        @Override public boolean isCaptureEnabled() { return true; }
        @Override public CharSequence getTitle() { return null; }
        @Override public String getFilenameHint() { return null; }
        @Override public Intent createIntent() { throw new AssertionError("Live capture must not open the file picker."); }
    }
}
