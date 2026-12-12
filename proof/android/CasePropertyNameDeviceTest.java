package org.commcare;

import android.os.Build;
import android.util.Log;
import java.io.StringReader;
import org.javarosa.xform.parse.XFormParser;
import org.javarosa.xpath.XPathParseTool;
import org.junit.Test;

import static org.junit.Assert.*;

/** HQ's build names a written property in a case block element and its bind
 *  (`xform.py::XFormCaseBlock.add_case_updates`), and a preloaded one in a
 *  setvalue's casedb read (`XForm.add_case_preloads`). Its own receipt,
 *  `case-property-name-device.sh`, apart from the connection name proof. */
public class CasePropertyNameDeviceTest {
    @Test public void parsesCasePropertyPathsOnApi23() throws Exception {
        assertEquals(23, Build.VERSION.SDK_INT);
        checkCasePropertyPaths(Build.VERSION.SDK_INT);
    }

    static void checkCasePropertyPaths(int sdk) throws Exception {
        Log.i("NovaCasePropertyNameProof", "sdk=" + sdk);
        checkProperty("status_note", true);
        checkProperty("aΩprobe", true);
        checkProperty("aაprobe", sdk >= 29);
        checkProperty("aᲐprobe", sdk >= 29);
        checkProperty("a名字", false);
        // HQ checks a preload's name separately. A calculation can read
        // these case children without a preload or an update of that key.
        checkCalculation("aΩprobe", true);
        checkCalculation("Ωprobe", true);
        checkCalculation("_probe", true);
        checkCalculation("first.name", true);
        checkCalculation("აprobe", sdk >= 29);
        checkCalculation("Აprobe", sdk >= 29);
        checkCalculation("名字", false);
    }

    private static void checkCalculation(String name, boolean expected) {
        String read = "instance(\"casedb\")/casedb/case[@case_id=\"c\"]/" + name;
        String form = "<h:html xmlns:h='http://www.w3.org/1999/xhtml' xmlns='http://www.w3.org/2002/xforms'>"
            + "<h:head><h:title>Visit</h:title><model><instance><data xmlns='http://example.test/case-property'>"
            + "<note/><observed/></data></instance><instance id='casedb' src='jr://instance/casedb'/>"
            + "<bind nodeset='/data/observed' calculate='" + read + "'/></model></h:head>"
            + "<h:body><input ref='/data/note'><label>Visit note</label></input></h:body></h:html>";
        assertEquals("calculation " + read, expected, parses(name, "calculation", read));
        assertEquals("opened form calculating " + name, expected, opens(name, "calculation form", form));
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
            Log.i("NovaCasePropertyNameProof", name + ": " + what + " parsed");
            return true;
        } catch (Exception refused) {
            Log.i("NovaCasePropertyNameProof", name + ": " + what + " " + refused.getMessage());
            return false;
        }
    }

    private static boolean opens(String name, String what, String xform) {
        try {
            assertNotNull(new XFormParser(new StringReader(xform)).parse());
            Log.i("NovaCasePropertyNameProof", name + ": " + what + " opened");
            return true;
        } catch (Exception refused) {
            Log.i("NovaCasePropertyNameProof", name + ": " + what + " " + refused.getMessage());
            return false;
        }
    }
}
