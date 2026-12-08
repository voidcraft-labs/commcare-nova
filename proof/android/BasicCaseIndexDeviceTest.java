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

    /** HQ's build names a written property in a case block element and its bind
     *  (`xform.py::XFormCaseBlock.add_case_updates`), and a preloaded one in a
     *  setvalue's casedb read (`XForm.add_case_preloads`). */
    @Test public void parsesThePropertyNameInItsCaseUpdateAndPreload() throws Exception {
        assertEquals(23, Build.VERSION.SDK_INT);
        checkProperty("status_note", true);
        checkProperty("aΩprobe", true);
        checkProperty("aაprobe", false);
        checkProperty("a名字", false);
    }

    private static void checkProperty(String name, boolean expected) throws Exception {
        String bind = "/data/case/update/" + name;
        String read = "instance(\"casedb\")/casedb/case[@case_id=\"c\"]/" + name;
        boolean bindParses = parses(name, "update bind", bind);
        boolean readParses = parses(name, "preload read", read);
        assertEquals("update bind " + bind, expected, bindParses);
        assertEquals("preload read " + read, expected, readParses);

        String head = "<h:html xmlns:h='http://www.w3.org/1999/xhtml' xmlns='http://www.w3.org/2002/xforms'>"
            + "<h:head><h:title>Visit</h:title><model><instance><data xmlns='http://example.test/case-property'>"
            + "<note/>";
        String tail = "</data></instance>";
        String body = "</model></h:head>"
            + "<h:body><input ref='/data/note'><label>Visit note</label></input></h:body></h:html>";
        String update = head
            + "<case xmlns='http://commcarehq.org/case/transaction/v2' case_id='c' date_modified='' user_id=''>"
            + "<update><" + name + "/></update></case>" + tail
            + "<bind nodeset='" + bind + "' calculate='/data/note'/>" + body;
        String preload = head + tail
            + "<instance id='casedb' src='jr://instance/casedb'/>"
            + "<setvalue event='xforms-ready' ref='/data/note' value='" + read + "'/>" + body;
        assertEquals("opened form writing " + name, expected, opens(name, "update form", update));
        assertEquals("opened form preloading " + name, expected, opens(name, "preload form", preload));
    }

    private static boolean parses(String name, String what, String path) {
        try {
            XPathParseTool.parseXPath(path);
            Log.i("NovaBasicCaseIndexProof", name + ": " + what + " parsed");
            return true;
        } catch (Exception refused) {
            Log.i("NovaBasicCaseIndexProof", name + ": " + what + " " + refused.getMessage());
            return false;
        }
    }

    private static boolean opens(String name, String what, String xform) {
        try {
            assertNotNull(new XFormParser(new StringReader(xform)).parse());
            Log.i("NovaBasicCaseIndexProof", name + ": " + what + " opened");
            return true;
        } catch (Exception refused) {
            Log.i("NovaBasicCaseIndexProof", name + ": " + what + " " + refused.getMessage());
            return false;
        }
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
