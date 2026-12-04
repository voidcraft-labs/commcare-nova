package org.commcare;

import android.os.Build;
import android.util.Log;
import java.io.StringReader;
import org.javarosa.xform.parse.XFormParser;
import org.javarosa.xpath.XPathParseTool;
import org.junit.Test;

import static org.junit.Assert.*;

public class BasicCaseIndexDeviceTest {
    @Test public void parsesTheNameInItsBasicCaseBinding() throws Exception {
        assertEquals(23, Build.VERSION.SDK_INT);
        check("parent.probe", true);
        check("probeé", true);
        check("Ωprobe", true);
        check("აprobe", false);
        check("AⅣprobe", false);
    }

    private static void check(String label, boolean expected) throws Exception {
        String path = "/data/subcase_0/case/index/" + label;
        boolean xpath;
        try {
            XPathParseTool.parseXPath(path);
            xpath = true;
        } catch (Exception refused) {
            Log.i("NovaBasicCaseIndexProof", label + ": XPath " + refused.getMessage());
            xpath = false;
        }
        assertEquals("index bind " + path, expected, xpath);

        String xform = "<h:html xmlns:h='http://www.w3.org/1999/xhtml' xmlns='http://www.w3.org/2002/xforms'>"
            + "<h:head><h:title>Visit</h:title><model><instance><data xmlns='http://example.test/case-index'>"
            + "<note/><subcase_0><case xmlns='http://commcarehq.org/case/transaction/v2' case_id='child' date_modified='' user_id=''>"
            + "<index><" + label + " case_type='household'/></index></case></subcase_0>"
            + "</data></instance><bind nodeset='" + path + "' calculate='&quot;parent&quot;'/></model></h:head>"
            + "<h:body><input ref='/data/note'><label>Visit note</label></input></h:body></h:html>";
        boolean opened = false;
        try {
            assertNotNull(new XFormParser(new StringReader(xform)).parse());
            opened = true;
        } catch (Exception refused) {
            Log.i("NovaBasicCaseIndexProof", label + ": form " + refused.getMessage());
        }
        assertEquals("opened Basic form with " + label, expected, opened);
        Log.i("NovaBasicCaseIndexProof", label + ": bind=" + xpath + " opened=" + opened);
    }
}
