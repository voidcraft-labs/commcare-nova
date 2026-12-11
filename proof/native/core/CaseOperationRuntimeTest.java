package nova.compatibility;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.Arrays;
import java.util.Collection;
import java.util.Date;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.TimeZone;
import java.util.Vector;
import org.commcare.cases.model.Case;
import org.commcare.cases.model.CaseIndex;
import org.commcare.core.process.XmlFormRecordProcessor;
import org.commcare.test.utilities.TestInstanceInitializer;
import org.commcare.util.mocks.MockDataUtils;
import org.commcare.util.mocks.MockUserDataSandbox;
import org.javarosa.core.model.FormDef;
import org.javarosa.core.model.FormIndex;
import org.javarosa.core.model.condition.EvaluationContext;
import org.javarosa.core.model.condition.IFunctionHandler;
import org.javarosa.core.model.data.DateTimeData;
import org.javarosa.core.model.data.IAnswerData;
import org.javarosa.core.model.data.StringData;
import org.javarosa.core.model.data.TimeData;
import org.javarosa.core.model.data.UncastData;
import org.javarosa.core.model.instance.ConcreteInstanceRoot;
import org.javarosa.core.model.instance.ExternalDataInstance;
import org.javarosa.core.model.instance.InstanceBase;
import org.javarosa.core.model.instance.InstanceRoot;
import org.javarosa.core.model.instance.TreeElement;
import org.javarosa.core.model.instance.utils.InstanceUtils;
import org.javarosa.core.model.utils.DateUtils;
import org.javarosa.core.model.utils.TimezoneProvider;
import org.javarosa.core.test.FormParseInit;
import org.javarosa.form.api.FormEntryController;
import org.javarosa.form.api.FormEntryModel;
import org.javarosa.form.api.FormEntryPrompt;
import org.javarosa.model.xform.XFormSerializingVisitor;
import org.javarosa.test_utils.ExprEvalUtils;
import org.javarosa.xml.util.InvalidStructureException;
import org.javarosa.xpath.XPathNodeset;
import org.javarosa.xpath.XPathParseTool;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.junit.runners.Parameterized;
import static org.junit.Assert.*;

/** Actual exported forms, native XPath, native case instance, native transaction
 * parser and storage records. In-memory storage does not prove rollback. */
@RunWith(Parameterized.class)
public class CaseOperationRuntimeTest {
    @Parameterized.Parameters(name = "HQ={0}")
    public static Collection<Object[]> paths() { return Arrays.asList(new Object[][]{{false}, {true}}); }
    private final boolean hq;
    public CaseOperationRuntimeTest(boolean hq) { this.hq = hq; }

    private static TreeElement node(String name, String value) {
        TreeElement node = new TreeElement(name, 0);
        if (value != null) node.setValue(new StringData(value));
        return node;
    }
    static final class Run {
        final MockUserDataSandbox sandbox = MockDataUtils.getStaticStorage();
        final FormParseInit parsed;
        final FormDef form;
        final String scenario;
        Run(String scenario, boolean hq) throws Exception {
            this(scenario, hq, null);
        }
        Run(String scenario, boolean hq, Instant clock) throws Exception {
            this(scenario, clock, new FormParseInit("/case/operation-" + scenario + (hq ? ".hq.xml" : ".xml")));
        }
        Run(String scenario, Instant clock, FormParseInit parsed) throws Exception {
            this.scenario = scenario;
            for (String[] seed : new String[][]{{"patient-1", "patient", "Original name"}, {"patient-2", "patient", "Other patient"}, {"visit-1", "visit", "Other visit"}}) {
                Case record = new Case(seed[2], seed[1]);
                record.setCaseId(seed[0]);
                record.setUserId("previous-owner");
                record.setProperty("nickname", "visit".equals(seed[1]) ? "Visit 1" : "Old nickname");
                if ("visit".equals(seed[1])) record.setIndex(new CaseIndex("parent", "patient", "patient-1"));
                record.setProperty("source_id", "Old source");
                if ("only-if-changed".equals(scenario)) {
                    record.setExternalId("007");
                    record.setProperty("small", "1.0E-4");
                    record.setProperty("decimal_written", "7");
                    record.setProperty("decimal_legacy", "7.0");
                }
                if ("retype".equals(scenario) && "patient-1".equals(seed[0])) {
                    record.setProperty("seen_on", "2026-04-17");
                }
                if ("sequence".equals(scenario) && "patient-1".equals(seed[0])) {
                    // Ordinary followup preloads override defaults, including blank
                    // properties. Verify the loaded instant rather than claiming a
                    // default runs on a preloaded writer.
                    record.setProperty("defaulted_at", "2026-04-17T16:53:41+05:30");
                    record.setProperty("visible_at", "2026-04-17T16:53:41+05:30");
                }
                if ("relation".equals(scenario) && "patient-1".equals(seed[0])) {
                    record.setProperty("proof_decimal_text", "007");
                    record.setProperty("proof_plain_number", "7");
                    record.setProperty("proof_exponent", "1.0E7");
                    record.setProperty("proof_precise", "7.000000000000001");
                    record.setProperty("proof_unparsed", "blue");
                }
                sandbox.getCaseStorage().write(record);
            }
            if ("relation".equals(scenario) || "query".equals(scenario)) {
                Case unrelated = new Case("Other child", "visit");
                unrelated.setCaseId("visit-2");
                unrelated.setUserId("previous-owner");
                unrelated.setProperty("nickname", "Visit 2");
                unrelated.setIndex(new CaseIndex("parent", "patient", "patient-2"));
                sandbox.getCaseStorage().write(unrelated);
            }
            if ("expression-retype".equals(scenario)) {
                // A patient whose id an answer keyed, which no operation may retype.
                Case keyed = new Case("Keyed patient", "patient");
                keyed.setCaseId(KEYED_PATIENT);
                keyed.setUserId("previous-owner");
                sandbox.getCaseStorage().write(keyed);
            }
            if ("nested".equals(scenario)) {
                Case household = new Case("Household name", "household");
                household.setCaseId("household-1");
                household.setUserId("previous-owner");
                household.setProperty("nickname", "Household value");
                sandbox.getCaseStorage().write(household);
                Case child = sandbox.getCaseStorage().getRecordForValue(Case.INDEX_CASE_ID, "patient-1");
                child.setIndex(new CaseIndex("parent", "household", "household-1"));
                sandbox.getCaseStorage().write(child);
            }
            this.parsed = parsed;
            form = parsed.getFormDef();
            if (clock != null) {
                // Override only the volatile clock through Core's supported
                // function-handler seam. The emitted expressions, datetime
                // coercion, triggers and formatter remain the real consumer.
                form.getEvaluationContext().addFunctionHandler(new IFunctionHandler() {
                    @Override public String getName() { return "now"; }
                    @Override public Vector<Class[]> getPrototypes() {
                        Vector<Class[]> prototypes = new Vector<>();
                        prototypes.add(new Class[0]);
                        return prototypes;
                    }
                    @Override public boolean rawArgs() { return false; }
                    @Override public Object eval(Object[] args, EvaluationContext context) {
                        return Date.from(clock);
                    }
                });
            }
            form.initialize(true, new TestInstanceInitializer(sandbox) {
                @Override public InstanceRoot generateRoot(ExternalDataInstance instance) {
                    if (!"commcaresession".equals(instance.getInstanceId())) return super.generateRoot(instance);
                    TreeElement session = node("session", null);
                    TreeElement context = node("context", null);
                    for (String key : new String[]{"deviceid", "username", "userid", "appversion"}) context.addChild(node(key, "fixture-" + key));
                    context.addChild(node("drift", "0"));
                    TreeElement data = node("data", null);
                    data.addChild(node("case_id", "nested".equals(scenario) ? "household-1" : "patient-1"));
                    if ("nested".equals(scenario)) data.addChild(node("case_id_patient", "patient-1"));
                    if ("own-links".equals(scenario)) {
                        // The registration's own case and its basic subcase take their ids from the entry's
                        // create datums (HQ's Form.session_var_for_action), which the suite's uuid() fills.
                        data.addChild(node("case_id_new_patient_0", NEW_PATIENT));
                        data.addChild(node("case_id_new_contact_1", NEW_CONTACT));
                    }
                    session.addChild(context);
                    session.addChild(data);
                    InstanceUtils.setUpInstanceRoot(session, instance.getInstanceId(), new InstanceBase(instance.getInstanceId()));
                    return new ConcreteInstanceRoot(session);
                }
            });
        }
        Object eval(String expression) throws Exception { return ExprEvalUtils.xpathEval(form.getEvaluationContext(), expression); }
        void answer(String path, String value) throws Exception {
            XPathNodeset nodes = (XPathNodeset)XPathParseTool.parseXPath(path).eval(form.getMainInstance(), form.getEvaluationContext());
            assertEquals("Answer one actual question " + path, 1, nodes.size());
            form.setValue(new StringData(value), nodes.getRefAt(0));
        }
        /** The question at {@code path} answered as form entry answers it: Core checks its constraint first. */
        int answerQuestion(String path, String value) throws Exception {
            FormEntryController controller = parsed.getFormEntryController();
            controller.jumpToIndex(FormIndex.createBeginningOfFormIndex());
            int steps = 0;
            int event;
            while ((event = controller.stepToNextEvent()) != FormEntryController.EVENT_END_OF_FORM) {
                if (++steps > 70) throw new AssertionError("Form entry did not terminate");
                FormIndex index = controller.getModel().getFormIndex();
                if (event == FormEntryController.EVENT_QUESTION && path.equals(index.getReference().toString(false))) {
                    return controller.answerQuestion(index, new StringData(value));
                }
            }
            throw new AssertionError("The form shows no question " + path);
        }
        /** The node at {@code path} made non-relevant, as a false relevance condition makes it
         * ({@code Condition.apply}), and every calculation and condition that reads it run again. */
        void hide(String path) throws Exception {
            XPathNodeset nodes = (XPathNodeset)XPathParseTool.parseXPath(path).eval(form.getMainInstance(), form.getEvaluationContext());
            assertEquals("Hide one actual node " + path, 1, nodes.size());
            form.getMainInstance().resolveReference(nodes.getRefAt(0)).setRelevant(false);
            form.triggerTriggerables(nodes.getRefAt(0));
        }
        void enter(String scenario) throws Exception {
            FormEntryController controller = parsed.getFormEntryController();
            controller.jumpToIndex(FormIndex.createBeginningOfFormIndex());
            int steps = 0;
            int event;
            boolean created = false;
            while ((event = controller.stepToNextEvent()) != FormEntryController.EVENT_END_OF_FORM) {
                if (++steps > 70) throw new AssertionError("Form entry did not terminate");
                if (event == FormEntryController.EVENT_PROMPT_NEW_REPEAT && "repeat".equals(scenario) && !created) {
                    controller.newRepeat();
                    created = true;
                }
            }
        }
        byte[] serialized() throws Exception {
            form.postProcessInstance();
            return new XFormSerializingVisitor().serializeInstance(form.getMainInstance());
        }
        void apply() throws Exception {
            XmlFormRecordProcessor.process(sandbox, new ByteArrayInputStream(serialized()));
        }
        /** The elements the submission holds below the form's {@code nova_operations} group, by name, in order. */
        java.util.List<String> submittedOperations() throws Exception {
            javax.xml.parsers.DocumentBuilderFactory factory = javax.xml.parsers.DocumentBuilderFactory.newInstance();
            factory.setNamespaceAware(true);
            org.w3c.dom.Document submitted = factory.newDocumentBuilder().parse(new ByteArrayInputStream(serialized()));
            java.util.List<String> found = new java.util.ArrayList<>();
            for (org.w3c.dom.Node group = submitted.getDocumentElement().getFirstChild(); group != null; group = group.getNextSibling()) {
                if (!"nova_operations".equals(group.getLocalName())) continue;
                for (org.w3c.dom.Node child = group.getFirstChild(); child != null; child = child.getNextSibling()) {
                    if (child.getNodeType() != org.w3c.dom.Node.ELEMENT_NODE) continue;
                    found.add(child.getLocalName() + (child.getFirstChild() == null ? "" : "/" + child.getFirstChild().getLocalName()));
                }
            }
            return found;
        }
        /** The properties the submission's own case block updates, by name, in order. */
        java.util.List<String> submittedUpdates() throws Exception {
            javax.xml.parsers.DocumentBuilderFactory factory = javax.xml.parsers.DocumentBuilderFactory.newInstance();
            factory.setNamespaceAware(true);
            org.w3c.dom.Document submitted = factory.newDocumentBuilder().parse(new ByteArrayInputStream(serialized()));
            java.util.List<String> found = new java.util.ArrayList<>();
            for (org.w3c.dom.Node block = submitted.getDocumentElement().getFirstChild(); block != null; block = block.getNextSibling()) {
                if (!"case".equals(block.getLocalName()) || !CASE_NAMESPACE.equals(block.getNamespaceURI())) continue;
                for (org.w3c.dom.Node part = block.getFirstChild(); part != null; part = part.getNextSibling()) {
                    if (!"update".equals(part.getLocalName())) continue;
                    for (org.w3c.dom.Node property = part.getFirstChild(); property != null; property = property.getNextSibling()) {
                        if (property.getNodeType() == org.w3c.dom.Node.ELEMENT_NODE) found.add(property.getLocalName());
                    }
                }
            }
            return found;
        }
        Case record(String id) { return sandbox.getCaseStorage().getRecordForValue(Case.INDEX_CASE_ID, id); }
    }
    private static final String NEW_PATIENT = "patient-new";
    private static final String NEW_CONTACT = "contact-new";
    private Run run(String scenario) throws Exception { return new Run(scenario, hq); }
    private static final String KEYED_PATIENT = "nova-case-v1:9ac52723-445f-54a7-8c1b-7e90c985637b:keyed";
    private static void assertVisit(Run run, String id, String name, boolean tagged) {
        Case visit = run.record(id);
        assertEquals("visit", visit.getTypeId());
        assertEquals(name, visit.getName());
        assertEquals("sequence".equals(run.scenario) ? "Old nickname" : "Original name", visit.getPropertyString("source_id"));
        assertEquals(tagged ? id : null, visit.getProperty("nickname"));
        assertEquals("-", visit.getUserId());
        assertTrue(visit.isClosed());
        assertEquals("Finished", visit.getPropertyString("final_note"));
        assertTrue(visit.getIndices().isEmpty());
    }
    @Test public void sequence() throws Exception {
        long started = System.currentTimeMillis();
        Run run = run("sequence");
        run.answer("/data/enabled", "yes");
        run.answer("/data/answer", "  Visit one  ");
        run.answer("/data/key", "write");
        run.answer("/data/ordinary_note", "Ordinary last");
        String id = (String)run.eval("/data/nova_operations/create_visit/case/@case_id");
        assertFalse(id.isEmpty());
        // One block reads another's id through current(): the update that targets the create and the create's
        // guard each hold the id the create wrote.
        assertEquals(id, run.eval("/data/nova_operations/tag_visit/case/@case_id"));
        assertEquals(id, run.eval("/data/nova_operations/nova_guard_create_visit_text/case/@case_id"));
        run.apply();
        assertVisit(run, id, "Visit one", true);
        assertEquals("Ordinary last", run.record("patient-1").getPropertyString("nickname"));
        assertEquals(4, run.sandbox.getCaseStorage().getNumRecords());
        for (String caseId : new String[]{"patient-1", id}) {
            String moment = run.record(caseId).getPropertyString("occurred_at");
            assertTrue("A datetime operation must retain its clock time: " + moment, moment.contains("T"));
            long saved = java.time.OffsetDateTime.parse(moment).toInstant().toEpochMilli();
            assertTrue("Saved instant outside submission: " + moment, saved >= started - 1000 && saved <= System.currentTimeMillis() + 1000);
        }
        for (String property : new String[]{"calculated_at", "defaulted_at", "visible_at"}) {
            String moment = run.record("patient-1").getPropertyString(property);
            assertTrue("An ordinary datetime field must retain its clock: " + property + "=" + moment, moment.contains("T"));
            long saved = java.time.OffsetDateTime.parse(moment).toInstant().toEpochMilli();
            // Each opens with now(): a starting value is the question's own default, and none of these reads the
            // case, so none opens with the patient's saved moment.
            assertTrue("Saved instant outside submission: " + moment, saved >= started - 1000 && saved <= System.currentTimeMillis() + 1000);
        }
        run.answer("/data/visible_at", "");
        run.apply();
        assertEquals("An active blank answer clears its saved datetime", "", run.record("patient-1").getPropertyString("visible_at"));
        assertTrue("The explicitly cleared datetime child still exists", run.record("patient-1").getProperties().containsKey("visible_at"));
        run.answer("/data/visible_at", "2030-01-01T12:34:56Z");
        run.answer("/data/enabled", "no");
        run.apply();
        assertEquals("An excluded answer must not overwrite the saved datetime", "", run.record("patient-1").getPropertyString("visible_at"));
        assertEquals(java.time.Instant.parse("2026-04-17T11:23:41Z"),
            java.time.OffsetDateTime.parse(run.record("patient-1").getPropertyString("reference_at")).toInstant());
    }
    private static final String[] CLOCK_ZONES = {
        "UTC", "America/Los_Angeles", "Asia/Kathmandu", "Pacific/Kiritimati"
    };
    private static final String[] CLOCK_INSTANTS = {
        "2026-09-30T06:57:00.123Z", "2026-09-30T23:57:00.123Z",
        "2027-01-01T00:30:00.123Z", "2024-03-01T00:30:00.123Z",
        "2026-03-08T09:30:00.123Z", "2026-03-08T10:30:00.123Z",
        "2026-11-01T08:30:00.123Z", "2026-11-01T09:30:00.123Z"
    };
    private static void clockZone(String id, Instant instant) {
        TimeZone timezone = TimeZone.getTimeZone(id);
        DateUtils.setTimezoneProvider(new TimezoneProvider() {
            @Override public TimeZone getTimezone() { return timezone; }
            @Override public int getTimezoneOffsetMillis() {
                return timezone.getOffset(instant.toEpochMilli());
            }
        });
    }
    private static String recordedClock(Instant instant, String writerZone) {
        // java.time supplies the independent instant/calendar expectation;
        // Core's %Z spells whole-hour offsets without a minute suffix.
        ZonedDateTime time = instant.atZone(ZoneId.of(writerZone));
        int minutes = time.getOffset().getTotalSeconds() / 60;
        String offset = "Z";
        if (minutes != 0) {
            int absolute = Math.abs(minutes);
            offset = String.format(Locale.ROOT, "%s%02d", minutes < 0 ? "-" : "+", absolute / 60);
            if (absolute % 60 != 0) offset += String.format(Locale.ROOT, ":%02d", absolute % 60);
        }
        return time.format(DateTimeFormatter.ofPattern("uuuu-MM-dd HH:mm:ss", Locale.ROOT)) + " " + offset;
    }
    private static TreeElement clockNode(FormDef form, String path) throws Exception {
        XPathNodeset target = (XPathNodeset) XPathParseTool.parseXPath(path)
            .eval(form.getMainInstance(), form.getEvaluationContext());
        assertEquals("One clock value at " + path, 1, target.size());
        return form.getMainInstance().resolveReference(target.getRefAt(0));
    }
    static FormEntryModel clockQuestion(FormDef form, String path) throws Exception {
        XPathNodeset target = (XPathNodeset) XPathParseTool.parseXPath(path)
            .eval(form.getMainInstance(), form.getEvaluationContext());
        assertEquals("One clock question at " + path, 1, target.size());
        FormEntryModel model = new FormEntryModel(form);
        FormEntryController controller = new FormEntryController(model);
        int events = 0;
        while (controller.stepToNextEvent() != FormEntryController.EVENT_END_OF_FORM) {
            assertTrue("Bounded sequence form", ++events < 100);
            if (model.getEvent() == FormEntryController.EVENT_QUESTION
                    && model.getFormIndex().getReference().equals(target.getRefAt(0))) return model;
        }
        throw new AssertionError("Missing clock question " + path);
    }
    @Test public void recordedClockTextPreservesWriterTimeAcrossReaderZones() throws Exception {
        int captures = 0, prompts = 0;
        try {
            for (String raw : CLOCK_INSTANTS) {
                Instant instant = Instant.parse(raw);
                for (String writer : CLOCK_ZONES) {
                    clockZone(writer, instant);
                    Run run = new Run("sequence", hq, instant);
                    IAnswerData typedClock = clockNode(run.form, "/data/calculated_at").getValue();
                    assertTrue("A clock saved to a datetime property remains typed", typedClock instanceof DateTimeData);
                    assertEquals("Typed clock keeps the complete instant", Date.from(instant), typedClock.getValue());
                    run.answer("/data/enabled", "yes");
                    FormEntryController answer = new FormEntryController(clockQuestion(run.form, "/data/visible_at"));
                    assertEquals(FormEntryController.ANSWER_OK, answer.answerQuestion(new DateTimeData(Date.from(instant))));
                    String expected = recordedClock(instant, writer);
                    for (String path : new String[]{"/data/recorded_clock", "/data/recorded_answer"}) {
                        IAnswerData text = clockNode(run.form, path).getValue();
                        assertTrue("Recorded text remains a string at " + path, text instanceof StringData);
                        assertEquals("Capture " + raw + " in " + writer + " at " + path, expected, text.getValue());
                    }
                    captures++;
                    for (String reader : CLOCK_ZONES) {
                        clockZone(reader, instant);
                        FormEntryPrompt prompt = clockQuestion(run.form, "/data/recorded_display").getQuestionPrompt();
                        String display = "Clock: " + expected + "; answer: " + expected;
                        String context = "Writer " + writer + ", reader " + reader + ", instant " + raw;
                        assertEquals(context + " plain", display, prompt.getQuestionText());
                        assertEquals(context + " Markdown", display, prompt.getMarkdownText());
                        prompts += 2;
                    }
                    assertEquals(FormEntryController.ANSWER_OK, answer.answerQuestion(null));
                    assertEquals("A blank typed answer leaves recorded text blank", "", run.eval("string(/data/recorded_answer)"));
                    assertEquals("The first-open clock text stays captured", expected, run.eval("string(/data/recorded_clock)"));
                }
            }
            assertEquals(32, captures);
            assertEquals(256, prompts);
        } finally {
            DateUtils.resetTimezoneProvider();
        }
    }
    /** The text CommCare HQ stores for a moment, UTC with six fraction digits and Z
     * (dimagi/utils/parsing.py::json_format_datetime): the text Nova writes for a date and time on a case
     * (lib/commcare/xform/datetimeCaseValue.ts::datetimeCaseValue). */
    private static String storedText(Instant instant) {
        return DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss.SSSSSS'Z'", Locale.ROOT)
            .format(instant.atOffset(java.time.ZoneOffset.UTC));
    }
    private static final String CASE_NAMESPACE = "http://commcarehq.org/case/transaction/v2";
    /** The text the family's sequence form submits at each case leaf named {@code property}, in document order,
     * with the clock at {@code instant} and visible_at answered with it. */
    private java.util.List<String> submittedLeaves(Instant instant, String property) throws Exception {
        Run run = new Run("sequence", hq, instant);
        run.answer("/data/enabled", "yes");
        FormEntryController answer = new FormEntryController(clockQuestion(run.form, "/data/visible_at"));
        assertEquals(FormEntryController.ANSWER_OK, answer.answerQuestion(new DateTimeData(Date.from(instant))));
        run.form.postProcessInstance();
        byte[] xml = new XFormSerializingVisitor().serializeInstance(run.form.getMainInstance());
        javax.xml.parsers.DocumentBuilderFactory factory = javax.xml.parsers.DocumentBuilderFactory.newInstance();
        factory.setNamespaceAware(true);
        org.w3c.dom.Document submitted = factory.newDocumentBuilder().parse(new ByteArrayInputStream(xml));
        java.util.List<String> found = new java.util.ArrayList<>();
        org.w3c.dom.NodeList leaves = submitted.getElementsByTagNameNS(CASE_NAMESPACE, property);
        for (int index = 0; index < leaves.getLength(); index++) found.add(leaves.item(index).getTextContent());
        return found;
    }
    /**
     * A date and time saved to a case is the text CommCare HQ stores for its moment, in every device zone: the
     * clock (read once into the operation's nova_instant_ node), a question's answer (through the basic
     * update's nova_datetime_ sibling) and a literal written with its own offset. Before, a device wrote its own
     * offset, so a list it ordered by the property put its own saves hours from the cases CommCare HQ sent it.
     */
    @Test public void datetimeWritesStoreTheMomentAsCommCareHqDoes() throws Exception {
        Instant instant = Instant.parse("2026-01-02T20:15:30.123Z");
        try {
            for (String zone : new String[]{"UTC", "Asia/Kolkata", "America/New_York", "Pacific/Kiritimati"}) {
                clockZone(zone, instant);
                String context = "Device in " + zone;
                java.util.List<String> occurred = submittedLeaves(instant, "occurred_at");
                assertFalse(context + ": the sequence form writes occurred_at", occurred.isEmpty());
                for (String text : occurred) assertEquals(context, storedText(instant), text);
                java.util.List<String> visible = submittedLeaves(instant, "visible_at");
                assertEquals(context + ": one update writes visible_at", 1, visible.size());
                assertEquals(context, storedText(instant), visible.get(0));
                java.util.List<String> reference = submittedLeaves(instant, "reference_at");
                assertEquals(context + ": one operation writes reference_at", 1, reference.size());
                assertEquals(context, "2026-04-17T11:23:41.000000Z", reference.get(0));
            }
        } finally {
            DateUtils.resetTimezoneProvider();
        }
    }
    @Test public void conditionalDependencyAndWrite() throws Exception {
        Run run = run("conditional");
        run.answer("/data/answer", "Conditional visit");
        run.answer("/data/enabled", "no");
        // A false condition leaves the create's block without its case and every condition group out, so the
        // consumers of the create, its guard among them, submit nothing.
        assertEquals(Arrays.asList("create_visit"), run.submittedOperations());
        run.apply();
        assertEquals(3, run.sandbox.getCaseStorage().getNumRecords());
        run.answer("/data/enabled", "yes");
        assertEquals(Arrays.asList("create_visit/case", "nova_condition_create_visit/nova_guard_create_visit_text",
            "nova_condition_tag_visit/tag_visit", "nova_condition_unlink_visit/unlink_visit",
            "nova_condition_finish_visit/finish_visit"), run.submittedOperations());
        String id = (String)run.eval("/data/nova_operations/create_visit/case/@case_id");
        assertEquals(id, run.eval("/data/nova_operations/nova_condition_create_visit/nova_guard_create_visit_text/case/@case_id"));
        assertEquals(id, run.eval("/data/nova_operations/nova_condition_tag_visit/tag_visit/case/@case_id"));
        run.apply();
        assertVisit(run, id, "Conditional visit", false);
    }
    private void retype(String scenario) throws Exception {
        Run run = run(scenario);
        run.answer("/data/destination", "patient-1");
        run.answer("/data/answer", "Promoted name");
        run.answer("/data/enabled", "no");
        run.apply();
        assertEquals("patient", run.record("patient-1").getTypeId());
        assertEquals("Original name", run.record("patient-1").getName());
        assertFalse(run.record("patient-1").isClosed());
        assertNull(run.record("patient-1").getProperty("changed_type_at"));
        run.answer("/data/enabled", "yes");
        run.apply();
        Case record = run.record("patient-1");
        assertEquals("visit", record.getTypeId());
        assertEquals("Promoted name", record.getName());
        assertEquals("Old source", record.getPropertyString("source_id"));
        assertTrue(record.getPropertyString("changed_type_at").contains("T"));
        java.time.OffsetDateTime.parse(record.getPropertyString("changed_type_at"));
        assertTrue(record.isClosed());
        if ("retype".equals(scenario)) {
            assertEquals("2026-04-17", record.getPropertyString("seen_on"));
        }
    }
    @Test public void anEmptySubmittedChildKeepsItsKeyOnTheDevice() throws Exception {
        MockUserDataSandbox sandbox = MockDataUtils.getStaticStorage();
        Case known = new Case("Patient", "patient");
        known.setCaseId(" record-7 ");
        known.setUserId("7.0");
        sandbox.getCaseStorage().write(known);
        String prefix = "<data><case xmlns='" + CASE_NAMESPACE
                + "' case_id=' record-7 ' date_modified='2026-04-17T00:00:00Z' user_id='worker'><update>";
        for (String[] submittedLeaves : new String[][]{
            {"<notes>Visit</notes>", "7.0"},
            {"<owner_id>changed-owner</owner_id>", "changed-owner"},
            {"<userid>21</userid>", "21"},
            {"<userid>21.0</userid>", "21.0"},
            {"<userid>old</userid><owner_id>new</owner_id>", "new"},
            {"<owner_id>old</owner_id><userid>newer</userid>", "newer"},
            {"<userid/><case-id/><external_id/><location_id/><weight>21</weight>", ""},
        }) {
            String submitted = prefix + submittedLeaves[0] + "</update></case></data>";
            XmlFormRecordProcessor.process(sandbox, new ByteArrayInputStream(submitted.getBytes(StandardCharsets.UTF_8)));
            Case saved = sandbox.getCaseStorage().getRecordForValue(Case.INDEX_CASE_ID, " record-7 ");
            assertEquals(submittedLeaves[1], saved.getUserId());
            assertEquals(submittedLeaves[1], saved.getPropertyString("userid"));
            assertEquals(submittedLeaves[1].isEmpty(), saved.getProperties().containsKey("case-id"));
            assertEquals(" record-7 ", saved.getProperty("case-id"));
            if (submittedLeaves[1].isEmpty()) {
                assertEquals("", saved.getExternalId());
                assertTrue(saved.getProperties().containsKey("location_id"));
                assertEquals("", saved.getPropertyString("location_id"));
                assertEquals("21", saved.getPropertyString("weight"));
            }
        }
    }
    @Test public void aKeyedCreateKeepsOnlyTheCasesOwnDeviceHistory() throws Exception {
        String caseId = "nova-case-v1:9ac52723-445f-54a7-8c1b-7e90c985637b:parallel-key";
        String submitted = "<data><case xmlns='" + CASE_NAMESPACE + "' case_id='" + caseId
                + "' date_modified='2026-04-17T00:00:00Z' user_id='worker'>"
                + "<create><case_name>My second visit</case_name><case_type>visit</case_type></create></case></data>";
        for (boolean holdsEarlierCase : new boolean[]{false, true}) {
            MockUserDataSandbox sandbox = MockDataUtils.getStaticStorage();
            if (holdsEarlierCase) {
                Case prior = new Case("Other worker's visit", "visit");
                prior.setCaseId(caseId);
                prior.setUserId("worker");
                prior.setProperty("outcome", "First worker's answer");
                prior.setExternalId("other-external");
                prior.setIndex(new CaseIndex("parent", "patient", "parent"));
                sandbox.getCaseStorage().write(prior);
            }
            XmlFormRecordProcessor.process(sandbox, new ByteArrayInputStream(submitted.getBytes(StandardCharsets.UTF_8)));
            Case saved = sandbox.getCaseStorage().getRecordForValue(Case.INDEX_CASE_ID, caseId);
            assertEquals("My second visit", saved.getName());
            assertEquals(holdsEarlierCase ? "First worker's answer" : null, saved.getProperty("outcome"));
            assertEquals(holdsEarlierCase ? "other-external" : null, saved.getExternalId());
            assertEquals(holdsEarlierCase ? 1 : 0, saved.getIndices().size());
        }
    }

    @Test public void parsedCaseTextTrimsPaddedInstantsAndBlankLinks() throws Exception {
        MockUserDataSandbox sandbox = MockDataUtils.getStaticStorage();
        String instant = "2026-01-02T04:30:00Z";
        String xml = "<data><case xmlns='" + CASE_NAMESPACE
                + "' case_id='padded' date_modified='2026-04-17T00:00:00Z' user_id='worker'>"
                + "<create><case_type>visit</case_type><case_name>Visit</case_name><owner_id>worker</owner_id></create>"
                + "<update><before> " + instant + "</before><after>" + instant + " </after>"
                + "<nonbreaking>\u00a0" + instant + "</nonbreaking><photo_url>   </photo_url></update></case></data>";
        XmlFormRecordProcessor.process(sandbox, new ByteArrayInputStream(xml.getBytes(StandardCharsets.UTF_8)));
        Case saved = sandbox.getCaseStorage().getRecordForValue(Case.INDEX_CASE_ID, "padded");
        assertEquals(instant, saved.getPropertyString("before"));
        assertEquals(instant, saved.getPropertyString("after"));
        assertEquals("\u00a0" + instant, saved.getPropertyString("nonbreaking"));
        assertEquals("", saved.getPropertyString("photo_url"));
    }

    @Test public void submittedUnicodeIndexIdentifiersAreExact() throws Exception {
        MockUserDataSandbox sandbox = MockDataUtils.getStaticStorage();
        Case parent = new Case("Parent", "household");
        parent.setCaseId("household-unicode");
        sandbox.getCaseStorage().write(parent);
        Case child = new Case("Child", "member");
        child.setCaseId("member-unicode");
        sandbox.getCaseStorage().write(child);
        String[] names = {"parént", "pare\u0301nt", "亲属", "par.ent", "par-ent"};
        StringBuilder submission = new StringBuilder("<data><case xmlns='http://commcarehq.org/case/transaction/v2'"
                + " case_id='member-unicode' date_modified='2026-04-17T00:00:00.000Z' user_id='worker'><index>");
        for (String name : names) {
            submission.append("<").append(name).append(" case_type='household' relationship='child'>")
                    .append("household-unicode</").append(name).append(">");
        }
        submission.append("</index></case></data>");
        XmlFormRecordProcessor.process(sandbox, new ByteArrayInputStream(
                submission.toString().getBytes(StandardCharsets.UTF_8)));
        Case saved = sandbox.getCaseStorage().getRecordForValue(Case.INDEX_CASE_ID, "member-unicode");
        assertEquals(names.length, saved.getIndices().size());
        for (String name : names) {
            assertTrue(name, saved.getIndices().stream().anyMatch(index ->
                    name.equals(index.getName()) && "household-unicode".equals(index.getTarget())
                            && "household".equals(index.getTargetType())));
        }
    }

    @Test public void sameCaseUpdatesFollowSubmittedBlockOrder() throws Exception {
        for (String[] writes : new String[][]{
                {"From the authored block", "From Case Management"},
                {"From the authored block"},
                {"From the authored block", ""},
                {"From Case Management", "From the authored block"}}) {
            MockUserDataSandbox sandbox = MockDataUtils.getStaticStorage();
            Case household = new Case("Original household", "household");
            household.setCaseId("household-order");
            household.setProperty("note", "Original");
            sandbox.getCaseStorage().write(household);
            StringBuilder submission = new StringBuilder("<data>");
            for (String value : writes) {
                submission.append("<case xmlns=\"http://commcarehq.org/case/transaction/v2\"")
                        .append(" case_id=\"household-order\" date_modified=\"2026-04-17T00:00:00.000Z\"")
                        .append(" user_id=\"worker\"><update><note>")
                        .append(value).append("</note></update></case>");
            }
            submission.append("</data>");
            XmlFormRecordProcessor.process(sandbox, new ByteArrayInputStream(
                    submission.toString().getBytes(StandardCharsets.UTF_8)));
            Case saved = sandbox.getCaseStorage().getRecordForValue(Case.INDEX_CASE_ID, "household-order");
            assertEquals(writes[writes.length - 1], saved.getPropertyString("note"));
        }
    }
    @Test public void sessionRetype() throws Exception { retype("retype"); }
    /** A guard is an update-only block after its operation's; where its test fails its case id is blank, and Core
     * refuses the whole submission (CaseXmlParserUtil.validateMandatoryProperty). One guard of each kind. */
    @Test public void aFailingGuardOfEachKindRefusesTheSubmission() throws Exception {
        String type = "/data/nova_operations/nova_guard_link_patient_type/case/@case_id";
        Run linked = run("link");
        linked.answer("/data/destination", "visit-1");
        assertEquals("A link to a case of another type", "", linked.eval(type));
        assertThrows(InvalidStructureException.class, linked::apply);
        String promoted = "/data/nova_operations/nova_condition_promote/promote/case/@case_id";
        String retype = "/data/nova_operations/nova_condition_promote/nova_guard_promote_retype/case/@case_id";
        String text = "/data/nova_operations/nova_condition_rename_promoted/nova_guard_rename_promoted_text/case/@case_id";
        Run keyed = run("expression-retype");
        keyed.answer("/data/enabled", "yes");
        keyed.answer("/data/answer", "Promoted name");
        keyed.answer("/data/destination", KEYED_PATIENT);
        assertEquals(KEYED_PATIENT, keyed.eval(promoted));
        assertEquals("A retype of a case whose id an answer keyed", "", keyed.eval(retype));
        assertEquals(KEYED_PATIENT, keyed.eval(text));
        assertThrows(InvalidStructureException.class, keyed::apply);
        Run blank = run("expression-retype");
        blank.answer("/data/enabled", "yes");
        blank.answer("/data/answer", "   ");
        blank.answer("/data/destination", "patient-1");
        assertEquals("patient-1", blank.eval(retype));
        assertEquals("A whitespace-only name", "", blank.eval(text));
        assertThrows(InvalidStructureException.class, blank::apply);
    }
    @Test public void expressionRetypeUsesSnapshot() throws Exception { retype("expression-retype"); }
    private void repeated(String scenario) throws Exception {
        Run run = run(scenario);
        run.enter(scenario);
        String base = "query".equals(scenario) ? "/data/items/item" : "/data/items";
        int count = "query".equals(scenario) ? 2 : 1;
        assertEquals((double)count, run.eval("count(" + base + ")"));
        Set<String> ids = new HashSet<>();
        for (int index = 1; index <= count; index++) {
            String scope = base + "[" + index + "]";
            run.answer(scope + "/answer", "Visit " + index);
            run.answer(scope + "/key", "write");
            String id = (String)run.eval(scope + "/nova_operations/create_visit/case/@case_id");
            // Each row's blocks read that row's create through current().
            assertEquals(id, run.eval(scope + "/nova_operations/nova_guard_create_visit_text/case/@case_id"));
            assertEquals(id, run.eval(scope + "/nova_operations/unlink_visit/case/@case_id"));
            ids.add(id);
        }
        assertEquals(count, ids.size());
        run.apply();
        for (int index = 1; index <= count; index++) {
            String id = (String)run.eval(base + "[" + index + "]/nova_operations/create_visit/case/@case_id");
            if (index == 1) assertVisit(run, id, "Visit " + index, true);
            else {
                Case skipped = run.record(id);
                assertEquals("Visit 2", skipped.getName());
                assertNull(skipped.getProperty("nickname"));
                assertEquals("fixture-userid", skipped.getUserId());
                assertTrue(skipped.isClosed());
                assertEquals("Finished", skipped.getPropertyString("final_note"));
                assertTrue(skipped.getIndices().isEmpty());
            }
        }
        assertEquals(("query".equals(scenario) ? 4 : 3) + count, run.sandbox.getCaseStorage().getNumRecords());
    }
    @Test public void repeatedGeneratedIds() throws Exception { repeated("repeat"); }
    @Test public void queryGeneratedIds() throws Exception { repeated("query"); }
    @Test public void exactAuthoredKeysAndBounds() throws Exception {
        String prefix = "nova-case-v1:9ac52723-445f-54a7-8c1b-7e90c985637b:";
        // The root keyed create's block sits in a one-row repeat, whose row form entry makes.
        String block = "/data/nova_operations/nova_keyed_create_visit/create_visit/case/@case_id";
        for (String key : new String[]{" External/42 ", "é", "e\u0301", "😀".repeat(102) + "x"}) {
            Run run = run("key");
            run.enter("key");
            assertEquals(1.0, run.eval("count(/data/nova_operations/nova_keyed_create_visit)"));
            run.answer("/data/answer", "Keyed visit");
            run.answer("/data/key", key);
            assertEquals(prefix + key, run.eval(block));
            assertEquals(prefix + key, run.eval("/data/nova_operations/nova_guard_create_visit_text/case/@case_id"));
            run.apply();
            assertEquals("Keyed visit", run.record(prefix + key).getName());
            assertEquals("fixture-userid", run.record(prefix + key).getUserId());
            assertEquals("patient-1", run.record(prefix + key).getIndices().get(0).getTarget());
        }
        for (String key : new String[]{"", "x".repeat(206), "😀".repeat(103)}) {
            Run run = run("key");
            run.enter("key");
            run.answer("/data/answer", "Keyed visit");
            run.answer("/data/key", key);
            assertThrows(InvalidStructureException.class, run::apply);
        }
    }
    @Test public void repeatedAuthoredKeysDeliberatelyMerge() throws Exception {
        Run run = run("key-query");
        run.enter("key-query");
        assertEquals(2.0, run.eval("count(/data/items/item)"));
        for (int index = 1; index <= 2; index++) {
            run.answer("/data/items/item[" + index + "]/answer", "Visit " + index);
            run.answer("/data/items/item[" + index + "]/key", " Shared ");
        }
        String expected = "nova-case-v1:9ac52723-445f-54a7-8c1b-7e90c985637b: Shared ";
        assertEquals(expected, run.eval("/data/items/item[1]/nova_operations/create_visit/case/@case_id"));
        assertEquals(expected, run.eval("/data/items/item[2]/nova_operations/create_visit/case/@case_id"));
        run.apply();
        assertEquals(4, run.sandbox.getCaseStorage().getNumRecords());
        assertEquals("Visit 2", run.record(expected).getName());
    }
    /** The same submitted rows as the HQ case-processing control. Core
     * applies the later create to an existing id after the earlier update. */
    @Test public void submittedOrderChangesAnExistingAliasAndKeepsIndependentEffects() throws Exception {
        String prefix = "nova-case-v1:9ac52723-445f-54a7-8c1b-7e90c985637b:";
        String conflict = prefix + "conflict";
        String commuting = prefix + "commuting";
        String distinct = "distinct-existing";
        MockUserDataSandbox sandbox = MockDataUtils.getStaticStorage();
        for (String id : new String[]{conflict, commuting, distinct}) {
            Case person = new Case("Original", "person");
            person.setCaseId(id);
            person.setUserId("u-1");
            person.setProperty("visits", "1");
            sandbox.getCaseStorage().write(person);
        }
        try (InputStream submitted = getClass().getResourceAsStream("/case-order/update-before-create.xml")) {
            assertNotNull(submitted);
            XmlFormRecordProcessor.process(sandbox, submitted);
        }
        var cases = sandbox.getCaseStorage();
        assertEquals("Created last", cases.getRecordForValue(Case.INDEX_CASE_ID, conflict).getName());
        Case independentWrites = cases.getRecordForValue(Case.INDEX_CASE_ID, commuting);
        assertEquals("Kept commuting", independentWrites.getName());
        assertEquals("2", independentWrites.getPropertyString("visits"));
        assertEquals("Different target", cases.getRecordForValue(Case.INDEX_CASE_ID, distinct).getName());
        assertEquals("Fresh independent", cases.getRecordForValue(Case.INDEX_CASE_ID, prefix + "fresh").getName());
    }

    @Test public void childlessBlocksDoNotLoadOrStampCasesOnTheDevice() throws Exception {
        String source;
        try (InputStream input = getClass().getResourceAsStream("/case-order/optional-case-action.xml")) {
            assertNotNull(input);
            source = new String(input.readAllBytes(), StandardCharsets.UTF_8);
        }
        String block = "<case xmlns='http://commcarehq.org/case/transaction/v2' "
            + "case_id='c-known' date_modified='2026-09-30T10:00:00Z' user_id='u-1'>%s</case>";
        Date before = Date.from(Instant.parse("2025-09-30T10:00:00Z"));
        Date later = Date.from(Instant.parse("2027-09-30T10:00:00Z"));
        Date submitted = Date.from(Instant.parse("2026-09-30T10:00:00Z"));
        for (Date previouslyModified : new Date[]{before, later}) for (String leaf : new String[]{"<close/>", "", "<update/>", null}) {
            String xml = source.replace("<!--case-block-->", leaf == null ? "" : String.format(block, leaf));
            byte[] data = xml.getBytes(StandardCharsets.UTF_8);
            MockUserDataSandbox sandbox = MockDataUtils.getStaticStorage();
            Case known = new Case("Case", "person");
            known.setCaseId("c-known");
            known.setUserId("u-1");
            known.setLastModified(previouslyModified);
            sandbox.getCaseStorage().write(known);
            XmlFormRecordProcessor.process(sandbox, new ByteArrayInputStream(data));
            Case after = sandbox.getCaseStorage().getRecordForValue(Case.INDEX_CASE_ID, "c-known");
            boolean action = leaf != null && !leaf.isEmpty();
            assertEquals(action ? submitted : previouslyModified, after.getLastModified());
            assertEquals("<close/>".equals(leaf), after.isClosed());

            MockUserDataSandbox withoutCase = MockDataUtils.getStaticStorage();
            if (action) {
                assertThrows(InvalidStructureException.class,
                    () -> XmlFormRecordProcessor.process(withoutCase, new ByteArrayInputStream(data)));
            } else {
                XmlFormRecordProcessor.process(withoutCase, new ByteArrayInputStream(data));
                assertEquals(0, withoutCase.getCaseStorage().getNumRecords());
            }
        }
        String emptyId = source.replace("<!--case-block-->", String.format(block, "").replace("c-known", ""));
        assertThrows(InvalidStructureException.class,
            () -> XmlFormRecordProcessor.process(MockDataUtils.getStaticStorage(),
                new ByteArrayInputStream(emptyId.getBytes(StandardCharsets.UTF_8))));
    }

    @Test public void openingDateChangesFromTheLocalCreateDayToTheRestoredCalendarDay() throws Exception {
        String source;
        try (InputStream input = getClass().getResourceAsStream("/case-order/optional-case-action.xml")) {
            assertNotNull(input);
            source = new String(input.readAllBytes(), StandardCharsets.UTF_8);
        }
        String block = "<case xmlns='http://commcarehq.org/case/transaction/v2' "
            + "case_id='new-case' date_modified='%s' user_id='u-1'>"
            + "<create><case_name>New</case_name><case_type>person</case_type></create>%s</case>";
        try {
            for (String[] witness : new String[][]{
                {"America/New_York", "2026-01-02T03:00:00Z"},
                {"Pacific/Kiritimati", "2026-01-01T17:00:00Z"},
                {"America/Los_Angeles", "2026-03-09T06:30:00Z"}
            }) {
                String zone = witness[0];
                Instant instant = Instant.parse(witness[1]);
                String restoredDay = instant.atZone(ZoneId.of("UTC")).toLocalDate().toString();
                String localDay = instant.atZone(ZoneId.of(zone)).toLocalDate().toString();
                assertNotEquals(restoredDay, localDay);
                clockZone(zone, instant);
                String localStamp = DateUtils.formatDateTime(Date.from(instant), DateUtils.FORMAT_ISO8601);
                assertTrue(localStamp, localStamp.startsWith(localDay));
                for (boolean restore : new boolean[]{false, true}) {
                    String stamp = restore ? witness[1].replace("Z", ".000000Z") : localStamp;
                    String extra = restore ? "<update><date_opened>" + restoredDay + "</date_opened></update>" : "";
                    MockUserDataSandbox sandbox = MockDataUtils.getStaticStorage();
                    String xml = source.replace("<!--case-block-->", String.format(block, stamp, extra));
                    XmlFormRecordProcessor.process(sandbox,
                        new ByteArrayInputStream(xml.getBytes(StandardCharsets.UTF_8)));
                    Case saved = sandbox.getCaseStorage().getRecordForValue(Case.INDEX_CASE_ID, "new-case");
                    String expectedDay = restore ? restoredDay : localDay;
                    assertEquals(zone, expectedDay, DateUtils.formatDate(saved.getDateOpened(), DateUtils.FORMAT_ISO8601));
                    assertEquals(zone, expectedDay, DateUtils.formatDate(saved.getLastModified(), DateUtils.FORMAT_ISO8601));
                }
            }
        } finally {
            DateUtils.resetTimezoneProvider();
        }
    }

    @Test public void dynamicLinkTargetRefusals() throws Exception {
        Run good = run("link");
        good.answer("/data/destination", "patient-2");
        good.apply();
        assertEquals("patient-2", good.record("patient-1").getIndices().get(0).getTarget());
        for (String bad : new String[]{"missing", "visit-1", "patient-1"}) {
            Run run = run("link");
            run.answer("/data/destination", bad);
            assertThrows("Reject absent, wrong-type and self targets: " + bad, InvalidStructureException.class, run::apply);
        }
    }
    @Test public void nestedMenuSelectsChildDatum() throws Exception {
        Run run = run("nested");
        run.apply();
        assertEquals("Original name", run.record("patient-1").getPropertyString("nickname"));
        assertEquals("Household value", run.record("household-1").getPropertyString("nickname"));
		assertEquals("patient-1", run.record("household-1").getPropertyString("last_patient_id"));
        assertEquals("Old nickname", run.record("patient-2").getPropertyString("nickname"));
    }
    @Test public void numericConsumersReadTheActualRestoredCaseText() throws Exception {
        Run run = run("relation");
        String row = "instance('casedb')/casedb/case[@case_id = 'patient-1']/";
        String original = row + "proof_decimal_text";
        String selected = "coalesce(" + original + ", 21)";
        String exponent = row + "proof_exponent";
        String precise = row + "proof_precise";
        String unparsed = row + "proof_unparsed";
        assertEquals("007", run.eval("string(" + selected + ")"));
        assertEquals(Boolean.FALSE, run.eval(selected + " = " + row + "proof_plain_number"));
        assertEquals(Boolean.TRUE, run.eval(selected + " = 7"));
        assertEquals(Boolean.FALSE, run.eval(exponent + " > 0"));
        assertEquals(Boolean.FALSE, run.eval("coalesce(" + unparsed + ", 21) > 0"));
        assertEquals(Boolean.TRUE, run.eval("string-length(string(coalesce(" + unparsed + ", 21))) > 0"));
        assertEquals(Boolean.TRUE, run.eval(precise + " > 7"));
        assertEquals(Boolean.TRUE, run.eval("coalesce(" + precise + ", 21) > 7"));
        assertEquals("Dose 1.0E-4", run.eval("concat('Dose ', coalesce(" + row + "proof_missing, 0.0001))"));
    }

    @Test public void relationUsesCandidatePropertiesAndSelectedParent() throws Exception {
        Run run = run("relation");
        run.answer("/data/answer", "Visit 2");
        run.apply();
        assertEquals("Old nickname", run.record("patient-1").getPropertyString("nickname"));
        run.answer("/data/answer", "Visit 1");
        run.apply();
        assertEquals("Matched child", run.record("patient-1").getPropertyString("nickname"));
        assertEquals("Old nickname", run.record("patient-2").getPropertyString("nickname"));
    }
    /** Core's order across the places a form's case changes take. A registration's own case and a
     * contact it creates at the form's root are Case Management's, whose blocks HQ's build appends after the form's
     * questions; two visits with computed names are Save to Case blocks in the root {@code nova_operations} group,
     * before them, the first indexed to the patient the form creates and the second to the contact. So each index
     * names a case whose create Core applies later in the same submission, as HQ's own basic subcases already do
     * to the case the form opens. Core takes the submission, and every case holds its index. */
    @Test public void aSaveToCaseCreateIndexesACaseALaterCaseManagementBlockCreates() throws Exception {
        Run run = run("own-links");
        run.answer("/data/patient_name", "New patient");
        run.answer("/data/contact_name", "New contact");
        run.answer("/data/visit_name", "Visit");
        assertEquals(Arrays.asList("visit_of_patient/case", "nova_guard_visit_of_patient_text/case",
            "visit_of_contact/case", "nova_guard_visit_of_contact_text/case"), run.submittedOperations());
        String ofPatient = (String)run.eval("/data/nova_operations/visit_of_patient/case/@case_id");
        String ofContact = (String)run.eval("/data/nova_operations/visit_of_contact/case/@case_id");
        assertEquals(NEW_PATIENT, run.eval("/data/nova_operations/visit_of_patient/case/index/parent"));
        assertEquals(NEW_CONTACT, run.eval("/data/nova_operations/visit_of_contact/case/index/parent"));
        run.apply();
        Case patient = run.record(NEW_PATIENT);
        assertEquals("patient", patient.getTypeId());
        assertEquals("New patient", patient.getName());
        Case contact = run.record(NEW_CONTACT);
        assertEquals("contact", contact.getTypeId());
        assertEquals(NEW_PATIENT, contact.getIndices().get(0).getTarget());
        for (String[] visit : new String[][]{{ofPatient, "Visit (patient)", "patient", NEW_PATIENT}, {ofContact, "Visit (contact)", "contact", NEW_CONTACT}}) {
            Case record = run.record(visit[0]);
            assertEquals("visit", record.getTypeId());
            assertEquals(visit[1], record.getName());
            assertEquals(1, record.getIndices().size());
            CaseIndex index = record.getIndices().get(0);
            assertEquals("parent", index.getName());
            assertEquals(visit[2], index.getTargetType());
            assertEquals(visit[3], index.getTarget());
        }
    }
    @Test public void restoredTimeDistinguishesAWallClockFromAnExplicitZone() {
        TimeZone previous = TimeZone.getDefault();
        try {
            TimeZone.setDefault(TimeZone.getTimeZone("Asia/Kolkata"));
            TimeData time = new TimeData();
            assertEquals("08:45:00.000", time.cast(new UncastData("08:45:00")).uncast().getString());
            assertEquals("14:15:00.000", time.cast(new UncastData("08:45:00Z")).uncast().getString());
            assertEquals("08:45:00.000", time.cast(new UncastData("08:45:00+05:30")).uncast().getString());
        } finally {
            TimeZone.setDefault(previous);
        }
    }

    @Test public void restoredDecimalUsesUntypedXPathConversions() throws Exception {
        Run run = run("only-if-changed");
        String row = "instance('casedb')/casedb/case[@case_id = 'patient-1']";
        assertEquals("1.0E-4", run.eval("string(" + row + "/small)"));
        assertEquals(false, run.eval(row + "/small > 0"));
        assertEquals(false, run.eval(row + "/decimal_written = " + row + "/decimal_legacy"));
        assertEquals(true, run.eval(row + "/decimal_legacy = 7"));
    }

    /** A save made only when the answer changed ({@code update_mode: edit}): the nickname, which opens with the
     * case's nickname, is in the case block only where it differs from the case's value in the case database, as
     * Nova's local form and HQ's build with {@code SAVE_ONLY_EDITED_FORM_FIELDS} both evaluate it, and the note
     * beside it is saved every time. */
    @Test public void aSaveOnlyIfChangedWritesTheAnswerOnlyWhereItDiffersFromTheCase() throws Exception {
        Run unchanged = run("only-if-changed");
        assertEquals("Old nickname", unchanged.eval("/data/nickname"));
        assertEquals(7.0, unchanged.eval("/data/decimal_code"));
        unchanged.answer("/data/note", "Seen");
        assertEquals(Arrays.asList("external_id", "note"), unchanged.submittedUpdates());
        unchanged.apply();
        assertEquals("Old nickname", unchanged.record("patient-1").getPropertyString("nickname"));
        assertEquals("Seen", unchanged.record("patient-1").getPropertyString("note"));
        assertEquals("previous-owner", unchanged.record("patient-1").getUserId());
        assertEquals("7", unchanged.record("patient-1").getExternalId());
        Run changed = run("only-if-changed");
        changed.answer("/data/nickname", "New nickname");
        changed.answer("/data/note", "Seen again");
        assertEquals(Arrays.asList("external_id", "nickname", "note"), changed.submittedUpdates());
        changed.apply();
        assertEquals("New nickname", changed.record("patient-1").getPropertyString("nickname"));
        assertEquals("Seen again", changed.record("patient-1").getPropertyString("note"));
    }
    private static final String NAME_QUESTION = "/data/full_name";
    /** The case family's capture follow-up, which renames the selected patient from its question
     * {@code full_name}: its case block reads the name through the question's trimmed sibling, and the question
     * carries the name's guard, so a worker meets a blank or over-long name at the question. */
    private Run renamed() throws Exception {
        return new Run("capture-followup", null, new FormParseInit("/case/capture-followup" + (hq ? ".hq.xml" : ".xml")));
    }
    @Test public void aBlankOrOverLongNameIsRefusedAtItsQuestion() throws Exception {
        for (String name : new String[]{"   ", " \t\r\n", "x".repeat(256)}) {
            Run run = renamed();
            Object preloaded = run.eval(NAME_QUESTION);
            assertEquals("A name of " + name.length() + " characters", FormEntryController.ANSWER_CONSTRAINT_VIOLATED, run.answerQuestion(NAME_QUESTION, name));
            assertEquals("The refused answer leaves the preloaded name", preloaded, run.eval(NAME_QUESTION));
        }
        for (String name : new String[]{"  Alice  ", "x".repeat(255)}) {
            Run run = renamed();
            assertEquals(FormEntryController.ANSWER_OK, run.answerQuestion(NAME_QUESTION, name));
            run.apply();
            assertEquals(name.trim(), run.record("patient-1").getName());
        }
    }
    @Test public void aHiddenNameQuestionLeavesTheCaseNameAlone() throws Exception {
        Run run = renamed();
        assertEquals(FormEntryController.ANSWER_OK, run.answerQuestion(NAME_QUESTION, "New name"));
        run.hide(NAME_QUESTION);
        run.apply();
        assertEquals("Original name", run.record("patient-1").getName());
    }
    @Test public void scalarNormalizationAndBounds() throws Exception {
        for (String value : new String[]{"\t Alice  Smith \r\n", "\u00a0Alice\u2003", "😀".repeat(127) + "x"}) {
            Run run = run("scalar");
            run.answer("/data/answer", value);
            run.answer("/data/destination", "  owner-2  ");
            run.answer("/data/key", "  External/42  ");
            run.apply();
            assertEquals(value.trim(), run.record("patient-1").getName());
            assertEquals("owner-2", run.record("patient-1").getUserId());
            assertEquals("External/42", run.record("patient-1").getExternalId());
        }
        Run clear = run("scalar");
        clear.answer("/data/answer", "Valid name");
        clear.answer("/data/destination", "owner-2");
        clear.answer("/data/key", " \t ");
        clear.apply();
        assertEquals("", clear.record("patient-1").getExternalId());
        for (String path : new String[]{"answer", "destination", "key"}) {
            for (String value : new String[]{"x".repeat(256), "😀".repeat(128)}) {
                Run run = run("scalar");
                run.answer("/data/answer", "Valid name");
                run.answer("/data/destination", "owner-2");
                run.answer("/data/" + path, value);
                assertThrows(InvalidStructureException.class, run::apply);
            }
        }
        for (String path : new String[]{"answer", "destination"}) {
            Run run = run("scalar");
            run.answer("/data/answer", "Valid name");
            run.answer("/data/destination", "owner-2");
            run.answer("/data/" + path, " \t ");
            assertThrows(InvalidStructureException.class, run::apply);
        }
    }

    /** The first form of the case family's document {@code name}, opened from its suite on this path. */
    private SuiteFormRun suiteRun(String name, int module, int index) throws Exception {
        org.json.JSONObject form = AdvancedFormRuntimeTest.app(name).getJSONArray("modules").getJSONObject(module)
            .getJSONArray("forms").getJSONObject(index);
        String file = name + (name.startsWith("root-") ? ".m" + module + "f" + index : "") + (hq ? ".hq.xml" : ".xml");
        return new SuiteFormRun("case", name, hq, file, form.getString("xmlns")).fill();
    }
    /** The cases the submission made that index {@code parent} under {@code relationship}, by their types; the
     * seeded cases, which index it too, are not among them. */
    private static java.util.List<String> indexedTo(SuiteFormRun run, String parent, String relationship) {
        java.util.List<String> types = new java.util.ArrayList<>();
        for (Case record : run.made()) {
            for (CaseIndex index : record.getIndices()) {
                if (parent.equals(index.getTarget()) && relationship.equals(index.getRelationship())) types.add(record.getTypeId());
            }
        }
        java.util.Collections.sort(types);
        return types;
    }
    /**
     * An extension link on a create operation of a follow-up form (the case family's extension {@code followup}:
     * an episode and a consent extending the loaded patient, each a Save to Case block, beside a basic visit child):
     * Core's case parser stores each extension link as an index whose relationship is {@code extension}, and the
     * child's as {@code child}. Catches an extension link written as a child index.
     */
    @Test public void anExtensionLinkOnACreatedOperationAtTheRootIsAnExtensionIndex() throws Exception {
        SuiteFormRun run = suiteRun("followup", 0, 0);
        String patient = run.datum("case_id");
        assertNotNull(patient);
        run.apply();
        assertEquals(Arrays.asList("consent", "episode"), indexedTo(run, patient, CaseIndex.RELATIONSHIP_EXTENSION));
        assertEquals(Arrays.asList("visit"), indexedTo(run, patient, CaseIndex.RELATIONSHIP_CHILD));
    }
    /** The same links in each row of a repeat of a registration (the case family's extension {@code repeat}): every
     * row's episode and consent extend the patient the form registers. */
    @Test public void anExtensionLinkOnACreatedOperationInARepeatIsAnExtensionIndexInEveryRow() throws Exception {
        SuiteFormRun run = suiteRun("repeat", 0, 0);
        String patient = run.datum("case_id_new_patient_0");
        assertNotNull(patient);
        int rows = (int)run.count("/data/records");
        assertEquals(SuiteFormRun.ROWS, rows);
        run.apply();
        java.util.List<String> extensions = new java.util.ArrayList<>();
        java.util.List<String> children = new java.util.ArrayList<>();
        for (int row = 0; row < rows; row++) { extensions.add("consent"); extensions.add("episode"); children.add("visit"); }
        java.util.Collections.sort(extensions);
        assertEquals(extensions, indexedTo(run, patient, CaseIndex.RELATIONSHIP_EXTENSION));
        assertEquals(children, indexedTo(run, patient, CaseIndex.RELATIONSHIP_CHILD));
    }
    /**
     * On targeted-root-case-block-names: a root question named as the element HQ's build appends for
     * a basic child case ({@code subcase_0}) or for the worker's update ({@code commcare_usercase}). HQ's build
     * appends that element beside the question's with no check ({@code xform.py::XForm._create_casexml},
     * {@code ::_add_usercase}), where the question's bind selected the block too and its path read two nodes
     * (outcome A, N1), so neither slot is eligible and each change takes Save to Case. On both paths each form
     * holds one element of the question's name, with no case block in it, and the case write still lands: the
     * member is made under the household the registration creates, and the worker's own case takes the visit's
     * place. Catches a slot kept beside the question, a case write lost in the fallback, or an answer the case
     * block overwrites.
     */
    @Test public void aRootQuestionNamedLikeTheBlockHqAppendsKeepsItsAnswerAndItsCaseWrite() throws Exception {
        SuiteFormRun register = suiteRun("root-case-block-names", 0, 0);
        String household = register.datum("case_id_new_household_0");
        assertNotNull(household);
        assertEquals(1.0, register.count("/data/subcase_0"), 0);
        assertEquals(0.0, register.count("/data/subcase_0/*"), 0);
        String notes = register.value("/data/subcase_0");
        String member = register.value("/data/member_name");
        assertFalse(notes.isEmpty());
        register.apply();
        assertEquals(notes, register.value("/data/subcase_0"));
        assertEquals(Arrays.asList("member"), indexedTo(register, household, CaseIndex.RELATIONSHIP_CHILD));
        boolean named = false;
        for (Case record : register.records()) named |= "member".equals(record.getTypeId()) && member.equals(record.getName());
        assertTrue("The registration made no member named " + member, named);

        SuiteFormRun check = suiteRun("root-case-block-names", 0, 1);
        String place = check.value("/data/place");
        assertEquals(1.0, check.count("/data/commcare_usercase"), 0);
        assertEquals(0.0, check.count("/data/commcare_usercase/*"), 0);
        assertFalse(check.value("/data/commcare_usercase").isEmpty());
        check.apply();
        assertEquals(place, check.record("worker-case").getPropertyString("last_place"));
    }
}
