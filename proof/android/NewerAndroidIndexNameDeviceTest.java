package org.commcare;

import android.os.Build;
import android.util.Log;
import java.io.StringReader;
import org.javarosa.xform.parse.XFormParser;
import org.javarosa.xpath.XPathParseTool;
import org.junit.Test;

import static org.junit.Assert.*;

/** The connection names `BasicCaseIndexDeviceTest` reads at the Android API 23 floor, read on a newer Android: the
 *  installed app's XPath lexer and XForm parser on that image's ART and Unicode tables. */
public class NewerAndroidIndexNameDeviceTest {
    @Test public void parsesTheNameInItsCaseBindingAboveTheFloor() throws Exception {
        int sdk = Build.VERSION.SDK_INT;
        assertTrue("runs above the API 23 floor, on " + sdk, sdk > 23);
        check(sdk, "parent.probe", true);
        check(sdk, "probeé", true);
        check(sdk, "Ωprobe", true);
        // A Georgian Mkhedruli letter is a lowercase letter from Unicode 11, which Android 10 (API 29) carries.
        check(sdk, "აprobe", true);
        check(sdk, "AⅣprobe", false);
        check(sdk, "中probe", false);
        CasePropertyNameDeviceTest.checkCasePropertyPaths(sdk);
    }

    private static void check(int sdk, String label, boolean expected) throws Exception {
        String path = "/data/case_open_probe/case/index/" + label;
        boolean xpath;
        try {
            XPathParseTool.parseXPath(path);
            xpath = true;
        } catch (Exception refused) {
            Log.i("NovaNewerIndexNameProof", label + ": XPath " + refused.getMessage());
            xpath = false;
        }
        String xform = "<h:html xmlns:h='http://www.w3.org/1999/xhtml' xmlns='http://www.w3.org/2002/xforms'>"
            + "<h:head><h:title>Visit</h:title><model><instance><data xmlns='http://example.test/case-index'>"
            + "<note/><case_open_probe><case xmlns='http://commcarehq.org/case/transaction/v2' case_id='child'"
            + " date_modified='' user_id=''><index><" + label + " case_type='household'/></index></case>"
            + "</case_open_probe></data></instance><bind nodeset='" + path + "' calculate='&quot;parent&quot;'/>"
            + "</model></h:head><h:body><input ref='/data/note'><label>Visit note</label></input></h:body></h:html>";
        boolean opened = false;
        try {
            assertNotNull(new XFormParser(new StringReader(xform)).parse());
            opened = true;
        } catch (Exception refused) {
            Log.i("NovaNewerIndexNameProof", label + ": form " + refused.getMessage());
        }
        Log.i("NovaNewerIndexNameProof", "sdk=" + sdk + " " + label + ": bind=" + xpath + " opened=" + opened);
        assertEquals("index bind " + path + " on API " + sdk, expected, xpath);
        assertEquals("opened form with " + label + " on API " + sdk, expected, opened);
    }
}
