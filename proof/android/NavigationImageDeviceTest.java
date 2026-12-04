package org.commcare;

import android.content.Context;
import android.graphics.Bitmap;
import android.os.Looper;
import android.os.NetworkOnMainThreadException;
import android.util.Log;
import androidx.test.platform.app.InstrumentationRegistry;
import org.commcare.utils.MediaUtil;
import org.junit.Test;
import java.util.concurrent.atomic.AtomicReference;
import static org.junit.Assert.*;

public class NavigationImageDeviceTest {
    @Test public void usesInstalledMainThreadPolicy() {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        var url = InstrumentationRegistry.getArguments().getString("imageUrl");
        assertNotNull(url);
        assertTrue(url.startsWith("http://127.0.0.1:"));
        var context = instrumentation.getTargetContext();
        assertTrue(context.getApplicationInfo().targetSdkVersion >= 36);
        assertEquals("network-on-main-thread", onUiThread(url));
        assertEquals("network-on-main-thread", onUiThread(url.replace("http:", "https:")));
        assertEquals("network-on-main-thread", onUiThread(url.replace("http:", "HTTP:")));
        assertEquals("network-on-main-thread", onUiThread(url.replace("http:", "HtTpS:")));
        Bitmap offMain = MediaUtil.inflateDisplayImage(context, url, 24, 24, true);
        assertNotNull("The same native loader must decode the image when called off the main thread.", offMain);
        assertEquals(0xffff0000, offMain.getPixel(0, 0));
    }

    private static String onUiThread(String url) {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        var outcome = new AtomicReference<String>();
        instrumentation.runOnMainSync(() -> {
            assertEquals(Looper.getMainLooper(), Looper.myLooper());
            try {
                Bitmap result = MediaUtil.inflateDisplayImage(context, url, 24, 24, true);
                outcome.set(result == null ? "no-bitmap" : "decoded-bitmap");
            } catch (NetworkOnMainThreadException denied) {
                outcome.set("network-on-main-thread");
            }
        });
        Log.i("NovaNativeImageProof", url + " render=" + outcome.get());
        return outcome.get();
    }
}
