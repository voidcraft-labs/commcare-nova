package org.commcare;

import android.content.Context;
import android.graphics.Bitmap;
import android.os.Looper;
import android.os.NetworkOnMainThreadException;
import android.util.Log;
import android.view.ContextThemeWrapper;
import android.view.View;
import androidx.test.platform.app.InstrumentationRegistry;
import org.commcare.cases.entity.Entity;
import org.commcare.suite.model.Detail;
import org.commcare.suite.model.DetailField;
import org.commcare.suite.model.Text;
import org.commcare.utils.MediaUtil;
import org.commcare.views.EntityDetailView;
import org.commcare.views.EntityView;
import org.javarosa.core.util.OrderedHashtable;
import org.junit.Test;
import java.util.Vector;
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
        assertEquals("network-on-main-thread", casePictureOnUiThread(url, false));
        assertEquals("network-on-main-thread", casePictureOnUiThread(url, true));
    }

    private static String casePictureOnUiThread(String url, boolean detailView) {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        var outcome = new AtomicReference<String>();
        instrumentation.runOnMainSync(() -> {
            var context = new ContextThemeWrapper(instrumentation.getTargetContext(),
                    androidx.appcompat.R.style.Theme_AppCompat_Light);
            var image = new DetailField.Builder();
            image.setHeader(Text.PlainText("Picture"));
            image.setTemplate(Text.PlainText(""));
            image.setTemplateForm("image");
            image.setTemplateWidthHint("100");
            var fields = new Vector<DetailField>();
            fields.add(image.build());
            var detail = new Detail("picture", null, null, null, new Vector<>(), fields,
                    new OrderedHashtable<>(), new Vector<>(), null, null, null, null,
                    null, null, null, null, null, false, false, null);
            var entity = new Entity<>(new Object[]{url}, new String[]{""},
                    new boolean[]{true}, "case", null, false, null, new String[]{""});
            try {
                if (detailView) {
                    new EntityDetailView(context, detail, entity, 0, 1);
                } else {
                    var row = EntityView.buildEntryEntityView(context, detail, entity,
                            null, 0, false, null);
                    row.measure(View.MeasureSpec.makeMeasureSpec(320, View.MeasureSpec.EXACTLY),
                            View.MeasureSpec.makeMeasureSpec(320, View.MeasureSpec.AT_MOST));
                }
                outcome.set("view-opened");
            } catch (NetworkOnMainThreadException denied) {
                outcome.set("network-on-main-thread");
            } catch (RuntimeException | AssertionError unexpected) {
                outcome.set(unexpected.getClass().getName() + ": " + unexpected.getMessage());
            }
        });
        Log.i("NovaNativeImageProof", (detailView ? "case detail" : "case row")
                + " render=" + outcome.get());
        return outcome.get();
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
