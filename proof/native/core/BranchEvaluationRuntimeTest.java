package nova.compatibility;

import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Set;
import java.util.Vector;
import org.javarosa.core.model.FormDef;
import org.javarosa.core.model.condition.EvaluationContext;
import org.javarosa.core.model.condition.IFunctionHandler;
import org.javarosa.core.model.data.IntegerData;
import org.javarosa.core.model.data.StringData;
import org.javarosa.core.model.instance.FormInstance;
import org.javarosa.core.model.instance.InstanceInitializationFactory;
import org.javarosa.core.model.instance.TreeElement;
import org.javarosa.model.xform.XPathReference;
import org.javarosa.xform.util.XFormUtils;
import org.javarosa.xpath.XPathParseTool;
import org.javarosa.xpath.expr.FunctionUtils;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

/**
 * Which arguments Core evaluates, over the checked-in control
 * (resources/branch-evaluation/rows.json) Preview's two evaluators are held to
 * in Vitest (lib/preview/xpath/__tests__/branchEvaluation.test.ts): an arm
 * if() or cond() does not select, and the right operand of an and or or its
 * left operand decides, are never evaluated, so a refusal or a random() there
 * has no effect; every other function evaluates all its arguments, and
 * coalesce() evaluates its arms again while it selects one. random() answers
 * through a handler that counts its calls (XPathFuncExpr.evalRaw consults a
 * handler before the built-in evalBody), which is the number of readings a
 * worker's history records.
 *
 * A second check holds the order a form's calculations run in
 * (resources/branch-evaluation/cascade.xml, the form
 * lib/preview/engine/__tests__/workerHistoryReplay.test.ts replays): an answer
 * cascades through each calculation that reads it once, in dependency order,
 * not the order the form declares them (FormDef.triggerTriggerables over the
 * sorted triggerables), so the score declared before the mode it reads sees
 * the mode the answer just set. Formplayer then loads the form again for each
 * request (FormSession's constructor → FormDef.initialize(false, …) →
 * initAllTriggerables), which runs every calculation once more before the
 * request's own change: the second evaluation Preview plays on Web Apps.
 */
public class BranchEvaluationRuntimeTest {
    private static JSONObject control() throws Exception {
        try (InputStream input = BranchEvaluationRuntimeTest.class.getResourceAsStream("/branch-evaluation/rows.json")) {
            assertNotNull("The branch-evaluation control is missing from the classpath", input);
            return new JSONObject(new String(input.readAllBytes(), StandardCharsets.UTF_8));
        }
    }

    private static final class CountingRandom implements IFunctionHandler {
        private final double value;
        int calls;

        CountingRandom(double value) { this.value = value; }

        @Override public String getName() { return "random"; }
        @Override public Vector<Class[]> getPrototypes() {
            Vector<Class[]> result = new Vector<>();
            result.add(new Class[0]);
            return result;
        }
        @Override public boolean rawArgs() { return false; }
        @Override public Object eval(Object[] args, EvaluationContext ignored) {
            calls++;
            return value;
        }
    }

    @Test public void evaluatesOnlyTheArgumentsTheControlStates() throws Exception {
        JSONObject input = control();
        double randomValue = input.getDouble("random");
        JSONArray rows = input.getJSONArray("rows");
        Set<String> ids = new HashSet<>();
        for (int index = 0; index < rows.length(); index++) {
            JSONObject row = rows.getJSONObject(index);
            String id = row.getString("id");
            String xpath = row.getString("xpath");
            assertTrue("Duplicate branch-evaluation row: " + id, ids.add(id));
            FormInstance instance = new FormInstance(new TreeElement("data", 0));
            EvaluationContext context = new EvaluationContext(instance);
            CountingRandom random = new CountingRandom(randomValue);
            context.addFunctionHandler(random);
            String message = id + ": " + xpath;
            if (row.has("throws")) {
                assertFalse("A refused row has no value: " + id, row.has("expect"));
                String refusal = row.getString("throws");
                try {
                    Object refused = XPathParseTool.parseXPath(xpath).eval(instance, context);
                    fail(message + ": Core was expected to throw " + refusal + ", and gave "
                        + (refused == null ? "null" : refused.toString()));
                } catch (Exception failure) {
                    assertEquals(message, refusal, failure.getClass().getSimpleName());
                }
            } else {
                String expected = row.getString("expect");
                Object result;
                try {
                    result = FunctionUtils.unpack(XPathParseTool.parseXPath(xpath).eval(instance, context));
                } catch (Exception failure) {
                    throw new AssertionError(message, failure);
                }
                if (result instanceof Double) {
                    assertEquals(message, Double.parseDouble(expected), (Double)result, 1e-9);
                } else if (result instanceof String) {
                    assertEquals(message, expected, result);
                } else {
                    fail(message + ": a row must produce a number or text, not "
                        + (result == null ? "null" : result.getClass().getName()));
                }
            }
            assertEquals(message + ": random() calls", row.getInt("draws"), random.calls);
        }
        for (String required : new String[]{"if-skips-then", "if-runs-then", "if-draws-none-untaken",
            "cond-skips-arms", "cond-skips-later-predicates", "cond-runs-fallback", "and-skips-right",
            "or-skips-right", "and-runs-right", "coalesce-runs-every-arm", "coalesce-draws-first-twice",
            "checklist-runs-every-argument", "depend-runs-every-argument"})
            assertTrue("Missing branch-evaluation row: " + required, ids.contains(required));
    }

    private static String text(FormDef form, String path) throws Exception {
        return FunctionUtils.toString(XPathParseTool.parseXPath("string(" + path + ")")
            .eval(form.getMainInstance(), form.getEvaluationContext()));
    }

    private static void answer(FormDef form, String path, org.javarosa.core.model.data.IAnswerData value) {
        form.setValue(value, XPathReference.getPathExpr(path).getReference());
    }

    @Test public void aCascadeRunsEachCalculationOnceInDependencyOrder() throws Exception {
        FormDef form;
        try (InputStream input = BranchEvaluationRuntimeTest.class.getResourceAsStream("/branch-evaluation/cascade.xml")) {
            assertNotNull("The branch-evaluation cascade form is missing from the classpath", input);
            form = XFormUtils.getFormFromInputStream(input);
        }
        form.initialize(true, new InstanceInitializationFactory());
        CountingRandom random = new CountingRandom(0.25);
        form.getEvaluationContext().addFunctionHandler(random);
        assertEquals("fixed", text(form, "/data/mode"));
        assertEquals("", text(form, "/data/score"));

        answer(form, "/data/amount", new IntegerData(5));
        assertEquals("The answer reaches mode before the score that reads it", "random", text(form, "/data/mode"));
        assertEquals("The score reads the mode the answer set, once", 1, random.calls);
        assertEquals("0.25", text(form, "/data/score"));

        answer(form, "/data/other", new StringData("unrelated"));
        assertEquals("An answer nothing reads runs no calculation on the device", 1, random.calls);

        form.initialize(false, new InstanceInitializationFactory());
        assertEquals("Formplayer's load of the form runs the score again", 2, random.calls);
        assertEquals("0.25", text(form, "/data/score"));
    }
}
