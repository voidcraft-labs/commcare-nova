package nova.compatibility;

import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Date;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TimeZone;
import java.util.TreeSet;
import org.javarosa.core.model.condition.EvaluationContext;
import org.javarosa.core.model.data.StringData;
import org.javarosa.core.model.instance.FormInstance;
import org.javarosa.core.model.instance.TreeElement;
import org.javarosa.core.model.instance.TreeReference;
import org.javarosa.core.model.utils.DateUtils;
import org.javarosa.xpath.XPathNodeset;
import org.javarosa.xpath.XPathParseTool;
import org.javarosa.xpath.expr.FunctionUtils;
import org.javarosa.xpath.expr.XPathExpression;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

/**
 * CommCare Core's own answers to the function vectors (lib/domain/expression/vocabulary/vectors.ts, written by
 * proof/native/producers/emit-function-vectors.ts): every Core function at its base calls and with each input class
 * at every argument position, and the bracket's result classes. Each vector is evaluated by Core's own parser and
 * evaluator over a form instance whose repeats hold the vector's nodes, as a form's repeats hold answers (a blank
 * answer is a node with no value), in the device's zone (ZONED_CLASSES) and the JVM's default locale.
 *
 * Core's answers are written to the family's directory as core-<zone>.json and must equal the committed golden,
 * proof/native/core/resources/function-vectors/<zone>.json, byte for byte. Preview's evaluator
 * (lib/preview/xpath/__tests__/functionVectors.test.ts) and the case store's compiler
 * (lib/case-store/sql/__tests__/functionVectors.postgres.test.ts) are held to that golden, so a golden that drifted
 * from Core fails here before it can mislead either. A changed vector is recorded by copying core-<zone>.json from
 * the run's native/function-vectors/ over the golden.
 */
public class FunctionVectorRuntimeTest {
    /** How long one vector may take: the longest wait a vector asks for (sleep) is a few milliseconds. */
    private static final int VECTOR_SECONDS = 20;

    private static JSONObject vectors() throws Exception {
        try (InputStream input = FunctionVectorRuntimeTest.class.getResourceAsStream("/function-vectors/vectors.json")) {
            assertNotNull("The function-vectors producer did not supply vectors.json", input);
            return new JSONObject(new String(input.readAllBytes(), StandardCharsets.UTF_8));
        }
    }

    /** The JVM's own zone is the device's: the named setup, user.timezone, and no DateUtils provider. */
    private static String deviceZone() {
        String label = System.getProperty("nova.proof.zone.label");
        assertNotNull("This class must run through a named native zone setup", label);
        String jvmId = System.getProperty("nova.proof.zone.jvm");
        assertNotNull("The native runner did not supply the JVM zone", jvmId);
        assertEquals("The JVM was started in the wrong zone", jvmId, TimeZone.getDefault().getID());
        assertEquals("The native runner must set user.timezone", jvmId, System.getProperty("user.timezone"));
        assertEquals("The vectors run only in device zones, never behind a Formplayer provider",
            "", System.getProperty("nova.proof.zone.provider", ""));
        DateUtils.resetTimezoneProvider();
        assertNull("A device zone has no named DateUtils zone", DateUtils.timezone());
        return label;
    }

    /**
     * A form instance whose repeat {@code name} holds one {@code name} per value, each with a {@code v} child holding
     * the value (none for a blank answer), after the repeat's template, as a parsed form holds a repeat.
     */
    private static FormInstance instance(JSONObject repeats) {
        TreeElement root = new TreeElement("data", 0);
        Iterator<String> names = repeats.keys();
        Set<String> sorted = new TreeSet<>();
        while (names.hasNext()) sorted.add(names.next());
        for (String name : sorted) {
            root.addChild(repeat(name, TreeReference.INDEX_TEMPLATE, null));
            JSONArray values = repeats.getJSONArray(name);
            for (int i = 0; i < values.length(); i++) root.addChild(repeat(name, i, values.getString(i)));
        }
        return new FormInstance(root);
    }

    private static TreeElement repeat(String name, int multiplicity, String value) {
        TreeElement element = new TreeElement(name, multiplicity);
        element.setRepeatable(true);
        TreeElement v = new TreeElement("v", 0);
        if (value != null && !value.isEmpty()) v.setValue(new StringData(value));
        element.addChild(v);
        return element;
    }

    /** Core's answer as one JSON object: its class, and its text as FunctionUtils.toString reads it. */
    private static String answer(String id, String source, JSONObject repeats) {
        StringBuilder out = new StringBuilder("{\"id\":").append(quote(id));
        try {
            FormInstance instance = instance(repeats);
            XPathExpression expression = XPathParseTool.parseXPath(source);
            Object value = expression.eval(instance, new EvaluationContext(instance));
            if (value instanceof XPathNodeset) {
                out.append(",\"kind\":\"nodeset\",\"values\":").append(texts(((XPathNodeset)value).toArgList()));
            } else if (value instanceof Object[]) {
                out.append(",\"kind\":\"sequence\",\"values\":").append(texts((Object[])value));
            } else if (value == null) {
                out.append(",\"kind\":\"null\"");
            } else {
                String kind = value instanceof Boolean ? "boolean"
                    : value instanceof Double ? "number"
                    : value instanceof String ? "string"
                    : value instanceof Date ? "date"
                    : "other:" + value.getClass().getName();
                out.append(",\"kind\":").append(quote(kind));
                out.append(",\"text\":").append(quote(FunctionUtils.toString(value)));
                if (value instanceof Date) {
                    out.append(",\"days\":").append(quote(FunctionUtils.toString(FunctionUtils.toNumeric(value))));
                    out.append(",\"fraction\":").append(quote(Double.toString(FunctionUtils.toDouble(value))));
                }
            }
        } catch (Exception | StackOverflowError failure) {
            // The class alone: a message can print an object's identity (sort-by formats its arguments).
            return "{\"id\":" + quote(id) + ",\"kind\":\"error\",\"error\":"
                + quote(failure.getClass().getSimpleName()) + "}";
        }
        return out.append("}").toString();
    }

    /**
     * A JSON string whose characters outside printable ASCII are escaped, so the golden holds Core's UTF-16 text
     * exactly: a function that splits a surrogate pair answers a lone surrogate, which UTF-8 cannot carry.
     */
    private static String quote(String value) {
        String quoted = JSONObject.quote(value);
        StringBuilder out = new StringBuilder(quoted.length());
        for (int i = 0; i < quoted.length(); i++) {
            char c = quoted.charAt(i);
            if (c < 0x20 || c > 0x7e) out.append(String.format("\\u%04x", (int)c));
            else out.append(c);
        }
        return out.toString();
    }

    private static String texts(Object[] values) {
        List<String> quoted = new ArrayList<>();
        for (Object value : values) quoted.add(quote(FunctionUtils.toString(value)));
        return "[" + String.join(",", quoted) + "]";
    }

    @Test
    public void coreAnswersEveryVectorAsTheGoldenRecords() throws Exception {
        String zone = deviceZone();
        JSONObject read = vectors();
        JSONArray vectors = read.getJSONArray("vectors");
        assertTrue("The producer wrote no vectors", vectors.length() > 0);
        List<String> lines = new ArrayList<>();
        // Each vector answers on a daemon thread of its own within a bound, so a vector Core never finishes is
        // named rather than holding the whole suite past the harness's deadline.
        java.util.concurrent.ExecutorService runner = java.util.concurrent.Executors.newCachedThreadPool(task -> {
            Thread thread = new Thread(task, "function-vector");
            thread.setDaemon(true);
            return thread;
        });
        try {
            for (int i = 0; i < vectors.length(); i++) {
                JSONObject vector = vectors.getJSONObject(i);
                java.util.concurrent.Future<String> answered = runner.submit(() ->
                    answer(vector.getString("id"), vector.getString("source"), vector.getJSONObject("repeats")));
                try {
                    lines.add(answered.get(VECTOR_SECONDS, java.util.concurrent.TimeUnit.SECONDS));
                } catch (java.util.concurrent.TimeoutException late) {
                    answered.cancel(true);
                    fail("Core did not answer " + vector.getString("source") + " (" + vector.getString("id")
                        + ") within " + VECTOR_SECONDS + " s in the " + zone + " zone. A vector must finish; replace "
                        + "the input that keeps Core working.");
                }
            }
        } finally {
            runner.shutdownNow();
        }
        String header = "{\"zone\":" + quote(zone) + ",\"jvm\":" + quote(TimeZone.getDefault().getID())
            + ",\"locale\":" + quote(Locale.getDefault().toLanguageTag()) + ",\"vectors\":[";
        String written = header + "\n" + String.join(",\n", lines) + "\n]}\n";
        Files.write(NativeProof.familyDirectory("function-vectors").resolve("core-" + zone + ".json"),
            written.getBytes(StandardCharsets.UTF_8));

        String golden;
        try (InputStream input = getClass().getResourceAsStream("/function-vectors/" + zone + ".json")) {
            assertNotNull("No golden is recorded for the " + zone + " zone. Copy core-" + zone + ".json from this run's "
                + "native/function-vectors/ to proof/native/core/resources/function-vectors/" + zone + ".json.", input);
            golden = new String(input.readAllBytes(), StandardCharsets.UTF_8);
        }
        if (golden.equals(written)) return;
        String[] expected = golden.split("\n");
        String[] actual = written.split("\n");
        List<String> differences = new ArrayList<>();
        for (int i = 0; i < Math.max(expected.length, actual.length) && differences.size() < 40; i++) {
            String was = i < expected.length ? expected[i] : "(none)";
            String is = i < actual.length ? actual[i] : "(none)";
            if (!was.equals(is)) differences.add("  golden: " + was + "\n  core:   " + is);
        }
        fail("Core's answers in the " + zone + " zone differ from the committed golden. If the vectors changed, copy "
            + "core-" + zone + ".json from this run's native/function-vectors/ over "
            + "proof/native/core/resources/function-vectors/" + zone + ".json. The first differences:\n"
            + String.join("\n", differences));
    }

    @Test
    public void everyFunctionCoreRegistersHasVectors() throws Exception {
        deviceZone();
        JSONObject read = vectors();
        Set<String> named = new TreeSet<>();
        JSONArray functions = read.getJSONArray("functions");
        for (int i = 0; i < functions.length(); i++) named.add(functions.getString(i));
        // The producer names the surface's jr-fn keys, the extractor's reading of buildFuncExpr. Core's own list of
        // its functions (FunctionUtils.funcList) holds no name outside them.
        Set<String> registered = new TreeSet<>(FunctionUtils.getXPathFuncListMap().keySet());
        registered.removeAll(named);
        assertEquals("Core lists functions the vectors do not name", new TreeSet<String>(), registered);
        Set<String> covered = new TreeSet<>();
        JSONArray vectors = read.getJSONArray("vectors");
        for (int i = 0; i < vectors.length(); i++) {
            Object function = vectors.getJSONObject(i).get("function");
            if (function instanceof String) covered.add((String)function);
        }
        assertEquals("Every Core function has a vector", named, covered);
    }
}
