package nova.compatibility;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.InputStreamReader;
import java.io.InputStream;
import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.*;
import org.commcare.suite.model.*;
import org.commcare.core.process.CommCareInstanceInitializer;
import org.commcare.core.interfaces.MemoryVirtualDataInstanceStorage;
import org.commcare.modern.session.SessionWrapper;
import org.commcare.session.SessionFrame;
import org.commcare.session.SessionInstanceBuilder;
import org.commcare.session.CommCareSession;
import org.commcare.session.RemoteQuerySessionManager;
import org.commcare.util.CommCarePlatform;
import org.commcare.cases.entity.Entity;
import org.commcare.cases.entity.EntitySorter;
import org.commcare.cases.entity.NodeEntityFactory;
import org.commcare.cases.instance.CaseDataInstance;
import org.commcare.cases.instance.CaseInstanceTreeElement;
import org.commcare.cases.model.Case;
import org.commcare.test.utilities.TestInstanceInitializer;
import org.commcare.util.mocks.MockDataUtils;
import org.commcare.util.mocks.MockUserDataSandbox;
import org.commcare.util.screen.QueryScreen;
import org.commcare.xml.SuiteParser;
import org.javarosa.core.model.FormDef;
import org.javarosa.core.model.condition.EvaluationContext;
import org.javarosa.core.model.data.StringData;
import org.javarosa.core.model.instance.*;
import org.javarosa.core.model.instance.utils.InstanceUtils;
import org.javarosa.core.services.locale.Localizer;
import org.javarosa.core.services.locale.LocalizerManager;
import org.javarosa.core.services.locale.TableLocaleSource;
import org.javarosa.model.xform.XPathReference;
import org.javarosa.test_utils.ExprEvalUtils;
import org.javarosa.xpath.XPathMissingInstanceException;
import org.javarosa.xform.util.XFormUtils;
import org.junit.Test;
import static org.junit.Assert.*;

public class SearchRuntimeTest {
    private static final class ReadOnlyParser extends SuiteParser {
        ReadOnlyParser(InputStream stream) throws IOException { super(stream, null, "nova-search", null, true, true, false); }
    }
    private Suite suite(String name, boolean hq) throws Exception {
        try (InputStream input = getClass().getResourceAsStream("/search/" + name + (hq ? ".hq-suite.xml" : ".suite.xml"))) {
            assertNotNull(name, input);
            return new ReadOnlyParser(input).parse();
        }
    }
    private static TreeElement node(String name, String value) {
        TreeElement node = new TreeElement(name, 0);
        if (value != null) node.setValue(new StringData(value));
        return node;
    }
    private static final class RuntimeData extends TestInstanceInitializer {
        final Set<String> local;
        final List<String> selected;
        RuntimeData(Set<String> local, List<String> selected) {
            this(MockDataUtils.getStaticStorage(), local, selected);
        }
        private RuntimeData(MockUserDataSandbox sandbox, Set<String> local, List<String> selected) {
            super(sandbox);
            this.local = local;
            this.selected = selected;
            for (String id : local) {
                Case c = new Case(id, "patient");
                c.setCaseId(id);
                sandbox.getCaseStorage().write(c);
            }
        }
        @Override public InstanceRoot generateRoot(ExternalDataInstance instance) {
            String id = instance.getInstanceId();
            // Allocate the native instance base without inventing an answered input root.
            if (id.startsWith("search-input:")) return new ConcreteInstanceRoot(null);
            TreeElement root;
            if (id.equals("commcaresession")) {
                root = node("session", null);
                TreeElement data = node("data", null);
                data.addChild(node("case_id", "patient-1"));
                data.addChild(node("search_case_id", "patient-1"));
                data.addChild(node("parent_id", "parent-1"));
                root.addChild(data);
                TreeElement user = node("user", null);
                TreeElement values = node("data", null);
                values.addChild(node("default_name", "Ada"));
                values.addChild(node("excluded_owners", " \towner-a \n owner-b\r "));
                user.addChild(values);
                root.addChild(user);
            } else if (id.equals("selected_cases") || id.equals("search_selected_cases")) {
                root = node("results", null);
                for (int i = 0; i < selected.size(); i++) {
                    TreeElement value = new TreeElement("value", i);
                    value.setValue(new StringData(selected.get(i)));
                    root.addChild(value);
                }
            } else if (id.equals("results") || id.equals("results:inline")) {
                root = node("results", null);
                for (int i = 1; i <= 6; i++) {
                    TreeElement c = new TreeElement("case", i - 1);
                    c.setAttribute(null, "case_id", "patient-" + i);
                    c.setAttribute(null, "case_type", i == 4 ? "other" : "patient");
                    c.setAttribute(null, "status", i == 3 ? "closed" : "open");
                    if (i == 5) c.addChild(node("commcare_is_related_case", "true"));
                    TreeElement index = node("index", null);
                    TreeElement parent = node("parent", i == 2 ? "parent-2" : "parent-1");
                    parent.setAttribute(null, "relationship", i == 6 ? "extension" : "child");
                    index.addChild(parent);
                    c.addChild(index);
                    root.addChild(c);
                }
            } else return super.generateRoot(instance);
            InstanceUtils.setUpInstanceRoot(root, id, instance.getBase());
            return new ConcreteInstanceRoot(root);
        }
        EvaluationContext context(Entry entry) {
            Hashtable<String, DataInstance> instances = entry.getInstances(null);
            for (String id : new ArrayList<>(instances.keySet())) instances.put(id, instances.get(id).initialize(this, id));
            return new EvaluationContext(null, instances);
        }
    }
    /** Complete the query that the real session currently needs, installing both sources
     * exactly as Formplayer's QueryScreen does when it accepts the server response. */
    private static void finishNamedQuery(SessionWrapper session, String storage, String answer, String caseId)
            throws Exception {
        QueryScreen screen = new QueryScreen(null, null, System.out, new MemoryVirtualDataInstanceStorage(), null);
        screen.init(session);
        assertEquals(storage, screen.getQueryDatum().getDataId());
        Hashtable<String, String> answers = new Hashtable<>();
        answers.put("first_name", answer);
        screen.answerPrompts(answers);
        String response = "<results><case case_id='" + caseId + "' status='open'/></results>";
        ExternalDataInstance result = screen.processResponse(
                new ByteArrayInputStream(response.getBytes(StandardCharsets.UTF_8)),
                URI.create("https://example.org/search").toURL(), screen.getQueryParams(false)).first;
        assertNotNull(result);
        screen.updateSession(result);
    }

    private void assertChildFormAnswer(boolean hq, CommCareInstanceInitializer initializer, String expected)
            throws Exception {
        String path = "/search/named-parent." + (hq ? "hq-form.xml" : "form.xml");
        try (InputStream input = getClass().getResourceAsStream(path)) {
            assertNotNull(path, input);
            FormDef form = XFormUtils.getFormFromInputStream(input);
            form.initialize(true, initializer);
            assertEquals(expected, ExprEvalUtils.xpathEval(form.getEvaluationContext(), "string(/data/question1)"));
        }
    }

    private void localizeNamedSearch(boolean hq) throws IOException {
        String path = "/search/named-parent." + (hq ? "hq.strings.txt" : "strings.txt");
        Hashtable<String, String> strings = new Hashtable<>();
        try (InputStream input = getClass().getResourceAsStream(path)) {
            assertNotNull(path, input);
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8))) {
                for (String line; (line = reader.readLine()) != null;) {
                    int delimiter = line.indexOf('=');
                    if (delimiter > 0) strings.put(line.substring(0, delimiter), line.substring(delimiter + 1));
                }
            }
        }
        LocalizerManager.init(true);
        Localizer localizer = LocalizerManager.getGlobalLocalizer();
        localizer.addAvailableLocale("en");
        localizer.registerLocaleResource("en", new TableLocaleSource(strings));
        localizer.setLocale("en");
    }

    @org.junit.After public void clearLocale() { LocalizerManager.clearInstance(); }

    @Test public void namedParentAndChildKeepTheirOwnPromptThroughRetryAndBack() throws Exception {
        for (boolean hq : new boolean[]{false, true}) {
            localizeNamedSearch(hq);
            Suite suite = suite("named-parent", hq);
            CommCarePlatform platform = new CommCarePlatform(2, 53, 0);
            platform.registerSuite(suite);
            MockUserDataSandbox worker = MockDataUtils.getStaticStorage();
            worker.setLoggedInUser(new org.javarosa.core.model.User("first-worker", "", "first-worker-id"));
            SessionWrapper session = new SessionWrapper(platform, worker);
            CommCareInstanceInitializer initializer = new CommCareInstanceInitializer(session, worker, platform);
            String parent = "results:FamilyLookup";
            String child = "results:MemberLookup";
            String read = "/input/field[@name='first_name']";
            session.setCommand("m0-f0");
            finishNamedQuery(session, parent, "North", "family");
            session.setEntityDatum(session.getNeededDatum(), "family");
            finishNamedQuery(session, child, "West", "member");
            EvaluationContext loaded = session.getEvaluationContext(initializer, "m0-f0", null);
            assertEquals("North", ExprEvalUtils.xpathEval(loaded, "string(instance('search-input:" + parent + "')" + read + ")"));
            assertEquals("West", ExprEvalUtils.xpathEval(loaded, "string(instance('search-input:" + child + "')" + read + ")"));
            session.stepBack(loaded);
            EvaluationContext beforeChild = session.getEvaluationContext(initializer, "m0-f0", null);
            assertNull(beforeChild.getInstance("search-input:" + child));
            assertEquals("North", ExprEvalUtils.xpathEval(beforeChild, "string(instance('search-input:" + parent + "')" + read + ")"));
            finishNamedQuery(session, child, "East", "other");
            EvaluationContext retried = session.getEvaluationContext(initializer, "m0-f0", null);
            assertEquals("East", ExprEvalUtils.xpathEval(retried, "string(instance('search-input:" + child + "')" + read + ")"));
            session.setEntityDatum(session.getNeededDatum(), "other");
            assertChildFormAnswer(hq, initializer, "North/East");
            session.clearAllState();
            session.setCommand("m0-f0");
            EvaluationContext fresh = session.getEvaluationContext(initializer, "m0-f0", null);
            for (String storage : Arrays.asList(parent, child)) {
                DataInstance declaration = fresh.getInstance("search-input:" + storage);
                assertNull(storage, declaration == null ? null : declaration.getRoot());
            }

            // The next worker enters the same app and the same form with a fresh session.
            MockUserDataSandbox otherWorker = MockDataUtils.getStaticStorage();
            otherWorker.setLoggedInUser(new org.javarosa.core.model.User("other-worker", "", "other-worker-id"));
            SessionWrapper next = new SessionWrapper(platform, otherWorker);
            CommCareInstanceInitializer nextInitializer = new CommCareInstanceInitializer(next, otherWorker, platform);
            next.setCommand("m0-f0");
            finishNamedQuery(next, parent, "South", "another-family");
            next.setEntityDatum(next.getNeededDatum(), "another-family");
            finishNamedQuery(next, child, "West", "another-member");
            next.setEntityDatum(next.getNeededDatum(), "another-member");
            assertChildFormAnswer(hq, nextInitializer, "South/West");
        }
    }

    @Test public void anUnusedResultPathWaitsToReadItsPredicateButNotItsOwnInstance() throws Exception {
        Entry entry = suite("inline", true).getEntry("m0-f0");
        EvaluationContext context = new RuntimeData(Collections.emptySet(), Collections.emptyList()).context(entry);
        String answer = "instance('search-input:results:inline')/input/field[@name='village']";
        String rows = "instance('results:inline')/results/case";
        String first = rows + "[" + answer + "='Ada'][1]/@case_id";
        assertEquals("Ready", ExprEvalUtils.xpathEval(context, "coalesce('Ready', " + first + ")"));
        for (String value : Arrays.asList("count(" + first + ")", "string(" + first + ")", answer)) {
            assertThrows(value, XPathMissingInstanceException.class, () ->
                ExprEvalUtils.xpathEval(context, "coalesce('Ready', " + value + ")"));
        }
        assertThrows(XPathMissingInstanceException.class, () ->
            ExprEvalUtils.xpathEval(context, "coalesce('', " + first + ")"));
    }

    @Test public void aSavedInlineAnswerStaysDormantWithoutItsQuery() throws Exception {
        String inputs = "instance('search-input:results:inline')/input/field";
        String saved = "if(count(" + inputs + ") > 0, " + inputs + "[@name='village'], '')";
        String field = "if(count(current()/../../results) > 0, case_name, " + saved + ")";
        for (boolean local : new boolean[]{true, false}) {
            String storage = local ? "casedb" : "results:inline";
            String path = local ? "instance('casedb')/casedb/case" : "instance('results:inline')/results/case";
            MockUserDataSandbox sandbox = MockDataUtils.getStaticStorage();
            Case record = new Case("Ada", "patient");
            record.setCaseId("patient-1");
            sandbox.getCaseStorage().write(record);
            CaseInstanceTreeElement root = new CaseInstanceTreeElement(new InstanceBase(storage), sandbox.getCaseStorage());
            Hashtable<String, DataInstance> instances = new Hashtable<>();
            instances.put(storage, new CaseDataInstance(new ExternalDataInstance(
                    local ? "jr://instance/casedb" : "jr://instance/remote/" + storage, storage, root, null)));
            EvaluationContext context = new EvaluationContext(null, instances);
            List<TreeReference> rows = context.expandReference(XPathReference.getPathExpr(path).getReference());
            assertEquals(1, rows.size());
            EvaluationContext row = new EvaluationContext(context, rows.get(0));
            assertThrows(XPathMissingInstanceException.class, () -> ExprEvalUtils.xpathEval(row, saved));
            assertEquals("Ada", ExprEvalUtils.xpathEval(row, field));
        }
    }

    @Test public void aRawSortCanDifferFromBothTheCalculatedFieldAndItsSavedAlternative() throws Exception {
        Entry entry = suite("inline", true).getEntry("m0-f0");
        EvaluationContext context = new RuntimeData(Collections.emptySet(), Collections.emptyList()).context(entry);
        EntityDatum selected = (EntityDatum)entry.getSessionDataReqs().lastElement();
        List<TreeReference> rows = context.expandReference(selected.getNodeset());

        // HQ's FormattedDetailColumn.sort_node emits a nonempty override directly.
        // Only the variable binding turns the first result's single space into a blank.
        String saved = "@case_type";
        String field = "if(count(current()/../../results) > 0, if(@case_id = 'patient-1', ' ', 2), " + saved + ")";
        String raw = "<xpath function=\"" + field + "\"/>";
        String bound = "<xpath function=\"$calculated_property\"><variable name=\"calculated_property\">"
                + raw + "</variable></xpath>";
        assertResultSort(context, rows, bound, raw, " ", "2", -1);
        assertResultSort(context, rows, bound, bound, "", "2", 1);
        assertResultSort(context, rows, bound, "<xpath function=\"" + saved + "\"/>", "patient", "patient", 0);
    }

    private static void assertResultSort(EvaluationContext context, List<TreeReference> rows, String template,
            String sort, String firstKey, String secondKey, int comparison) throws Exception {
        String xml = "<suite version=\"1\"><detail id=\"rows\"><title><text/></title><field>"
                + "<header><text/></header><template><text>" + template + "</text></template>"
                + "<sort type=\"string\" order=\"1\" direction=\"ascending\" blanks=\"last\"><text>"
                + sort + "</text></sort></field></detail></suite>";
        Detail detail = new ReadOnlyParser(new ByteArrayInputStream(xml.getBytes(StandardCharsets.UTF_8)))
                .parse().getDetail("rows");
        NodeEntityFactory factory = new NodeEntityFactory(detail, context);
        Entity<TreeReference> first = factory.getEntity(rows.get(0));
        Entity<TreeReference> second = factory.getEntity(rows.get(1));
        assertEquals(sort, firstKey, first.getSortField(0));
        assertEquals(sort, secondKey, second.getSortField(0));
        EntitySorter sorter = new EntitySorter(detail.getFields(), false, new int[]{0}, args -> fail());
        assertEquals(sort, comparison, Integer.signum(sorter.compare(first, second)));
    }

    @Test public void leadingResultAttributesCompareWithTheDisplayedCase() throws Exception {
        Entry entry = suite("inline", true).getEntry("m0-f0");
        EvaluationContext context = new RuntimeData(Collections.emptySet(), Collections.emptyList()).context(entry);
        EntityDatum selected = (EntityDatum)entry.getSessionDataReqs().lastElement();
        TreeReference first = context.expandReference(selected.getNodeset()).get(0);
        EvaluationContext row = new EvaluationContext(context, first);
        String rows = "instance('results:inline')/results/case";
        assertEquals("patient-1", ExprEvalUtils.xpathEval(row, "string(@case_id)"));
        // TreeUtilities tries a leading attribute predicate in a batch.
        // With a computed right side or a preceding ordinary filter,
        // both operands belong to each candidate.
        assertEquals(5.0, ExprEvalUtils.xpathEval(row, "count(" + rows + "[@case_id != @case_id])"));
        assertEquals(0.0, ExprEvalUtils.xpathEval(row, "count(" + rows + "[@case_id != string(@case_id)])"));
        assertEquals(0.0, ExprEvalUtils.xpathEval(row, "count(" + rows + "[not(commcare_is_related_case=true())][@case_id != @case_id])"));
    }

    @Test public void indexedResultsCompareExactIdsAgainstTheDisplayedCase() throws Exception {
        Entry entry = suite("inline", true).getEntry("m0-f0");
        EntityDatum selected = (EntityDatum)entry.getSessionDataReqs().lastElement();
        String instance = "results:inline";
        String rows = "instance('results:inline')/results/case";
        String different = "count(" + rows + "[@case_id != @case_id])";
        TreeElement xml = node("results", null);
        MockUserDataSandbox sandbox = MockDataUtils.getStaticStorage();
        for (String id : new String[]{"01", "1"}) {
            TreeElement patient = new TreeElement("case", xml.getNumChildren());
            patient.setAttribute(null, "case_id", id);
            patient.setAttribute(null, "case_type", "patient");
            patient.setAttribute(null, "status", "open");
            xml.addChild(patient);
            Case record = new Case(id, "patient");
            record.setCaseId(id);
            sandbox.getCaseStorage().write(record);
        }
        // Formplayer's CaseSearchHelper.getExternalRoot can supply either root.
        CaseInstanceTreeElement indexed = new CaseInstanceTreeElement(new InstanceBase(instance), sandbox.getCaseStorage());
        for (AbstractTreeElement<?> root : new AbstractTreeElement<?>[]{xml, indexed}) {
            Hashtable<String, DataInstance> instances = new Hashtable<>();
            instances.put(instance, new CaseDataInstance(new ExternalDataInstance(
                    "jr://instance/remote/" + instance, instance, root, null)));
            EvaluationContext context = new EvaluationContext(null, instances);
            List<TreeReference> displayed = context.expandReference(selected.getNodeset());
            assertEquals(2, displayed.size());
            for (TreeReference ref : displayed) {
                EvaluationContext row = new EvaluationContext(context, ref);
                // XML attributes compare as numbers. The index looks up exact strings.
                assertEquals(root == indexed ? 1.0 : 2.0, ExprEvalUtils.xpathEval(row, "count(" + rows + "[@case_id = '1'])"));
                assertEquals(root == indexed ? 1.0 : 0.0, ExprEvalUtils.xpathEval(row, different));
                assertEquals(root == indexed ? 2.0 : "alone", ExprEvalUtils.xpathEval(row, "if(" + different + " = 0, 'alone', 2)"));
                assertEquals(root == indexed ? 1.0 : 0.0, ExprEvalUtils.xpathEval(row, "count(" + rows + "[@case_id != string(@case_id)])"));
                // The indexed root gathers every leading key before looking
                // up the first. XML never runs an ordinary bracket on no hits.
                String miss = "count(" + rows + "[@case_id='missing']";
                String invalid = "substr(@case_id, 0, -99)";
                String lookup = miss + "[@owner_id=" + invalid + "])";
                if (root == indexed) {
                    assertThrows(StringIndexOutOfBoundsException.class, () -> ExprEvalUtils.xpathEval(row, lookup));
                    assertThrows(StringIndexOutOfBoundsException.class, () ->
                            ExprEvalUtils.xpathEval(row, "count(" + rows + "[@owner_id=" + invalid + "][false()])"));
                } else {
                    assertEquals(0.0, ExprEvalUtils.xpathEval(row, lookup));
                }
                assertEquals(0.0, ExprEvalUtils.xpathEval(row, miss + "[case_name=" + invalid + "])"));
                assertEquals(0.0, ExprEvalUtils.xpathEval(row, "count(" + rows + "[not(commcare_is_related_case=true())][@case_id != @case_id])"));
            }
        }
    }

    @Test public void nativeSelectionFiltersTypeRelatedRowsStatusAndParent() throws Exception {
        for (boolean hq : new boolean[]{false, true}) for (String scenario : new String[]{"inline", "parent", "multiple", "remote", "remote-multiple"}) {
            Entry entry = suite(scenario, hq).getEntry(scenario.startsWith("remote") ? "search_command.m0" : "m0-f0");
            EvaluationContext context = new RuntimeData(Collections.emptySet(), Collections.emptyList()).context(entry);
            EntityDatum selected = (EntityDatum)entry.getSessionDataReqs().lastElement();
            List<String> ids = new ArrayList<>();
            for (TreeReference ref : context.expandReference(selected.getNodeset())) ids.add((String)context.resolveReference(ref).getAttribute(null, "case_id").getValue().getValue());
            // Remote Search returns closed results; the inline form path requires open cases.
            assertEquals(scenario + " hq=" + hq, scenario.equals("parent") ? Arrays.asList("patient-1") : scenario.startsWith("remote") ? Arrays.asList("patient-1", "patient-2", "patient-3", "patient-6") : Arrays.asList("patient-1", "patient-2", "patient-6"), ids);
        }
    }
    @Test public void nativeClaimIncludesOnlyMissingSelectedCases() throws Exception {
        for (boolean hq : new boolean[]{false, true}) for (String scenario : new String[]{"inline", "parent", "multiple", "remote", "remote-multiple"}) for (boolean allLocal : new boolean[]{false, true}) {
            boolean multiple = scenario.contains("multiple");
            Set<String> local = new HashSet<>(allLocal ? Arrays.asList("patient-1", "patient-2", "parent-1") : Arrays.asList("patient-2", "parent-1"));
            Entry entry = suite(scenario, hq).getEntry(scenario.startsWith("remote") ? "search_command.m0" : "m0-f0");
            EvaluationContext context = new RuntimeData(local, Arrays.asList("patient-1", "patient-2")).context(entry);
            PostRequest post = entry.getPostRequest();
            assertEquals(scenario + " hq=" + hq, !allLocal, post.isRelevant(context));
            // A single selection stays in the body even when the request is irrelevant.
            assertEquals(allLocal && (multiple || scenario.equals("parent")) ? Collections.emptyList() : Arrays.asList("patient-1"), new ArrayList<>(post.getEvaluatedParams(context, false).get("case_id")));
        }
    }
    @Test public void nativeDetailReadsOnlyTheTypedSupportingParent() throws Exception {
        for (boolean hq : new boolean[]{false, true}) for (boolean correctType : new boolean[]{false, true}) for (String scenario : new String[]{"multiple", "remote-multiple"}) {
            boolean remote = scenario.startsWith("remote");
            Suite suite = suite(scenario, hq);
            Entry entry = suite.getEntry(remote ? "search_command.m0" : "m0-f0");
            EvaluationContext context = new RuntimeData(Collections.emptySet(), Collections.emptyList()).context(entry);
            TreeElement root = (TreeElement)context.getInstance(remote ? "results" : "results:inline").getRoot();
            TreeElement parent = new TreeElement("case", 6);
            parent.setAttribute(null, "case_id", "parent-1");
            parent.setAttribute(null, "case_type", correctType ? "patient" : "other");
            parent.addChild(node("first_name", "Family"));
            parent.addChild(node("commcare_is_related_case", "true"));
            root.addChild(parent);
            EntityDatum selected = (EntityDatum)entry.getSessionDataReqs().lastElement();
            TreeReference first = context.expandReference(selected.getNodeset()).get(0);
            Detail detail = suite.getDetail(remote ? "m0_search_short" : "m0_case_short");
            assertEquals(2, detail.getFields().length);
            assertEquals(correctType ? "Family" : "", ((Text)detail.getFields()[1].getTemplate()).evaluate(new EvaluationContext(context, first)));
        }
    }
    @Test public void nativeQueryManagerOwnsDefaultsHiddenInputsAndAnswerPayloads() throws Exception {
        for (boolean hq : new boolean[]{false, true}) for (String scenario : new String[]{"automatic", "hidden", "advanced", "remote-defaults"}) {
            Suite suite = suite(scenario, hq);
            CommCarePlatform platform = new CommCarePlatform(2, 53, 0);
            platform.registerSuite(suite);
            CommCareSession session = new CommCareSession(platform);
            String command = scenario.startsWith("remote") ? "search_command.m0" : "m0-f0";
            session.setCommand(command);
            RemoteQuerySessionManager manager = RemoteQuerySessionManager.buildQuerySessionManager(session, new RuntimeData(Collections.emptySet(), Collections.emptyList()).context(suite.getEntry(command)), Arrays.asList("text"));
            assertNotNull(manager);
            assertEquals(scenario.equals("automatic") || scenario.equals("hidden"), manager.doDefaultSearch());
            Map<String, String> expectedAnswers = new HashMap<>();
            if (scenario.equals("hidden")) expectedAnswers.put("search_time", "now");
            if (scenario.equals("remote-defaults")) { expectedAnswers.put("first_name", "Ada"); expectedAnswers.put("echo", "Ada"); }
            assertEquals(expectedAnswers, manager.getUserAnswers());
            com.google.common.collect.Multimap<String, String> expected = com.google.common.collect.ArrayListMultimap.create();
            expected.put("case_type", "patient");
            if (scenario.equals("automatic") || scenario.equals("advanced")) expected.put("_xpath_query", "match-all()");
            if (scenario.equals("remote-defaults")) {
                expected.put("_xpath_query", "first_name = \"Ada\"");
                expected.put("first_name", "Ada");
                expected.put("commcare_blacklisted_owner_ids", "owner-a owner-b");
            }
            assertEquals(scenario + " hq=" + hq, expected, manager.getRawQueryParams(false));
            if (scenario.equals("advanced") || scenario.equals("remote-defaults")) {
                String key = scenario.equals("advanced") ? "note" : "echo";
                manager.answerUserPrompt(key, "Bea");
                expected.replaceValues("_xpath_query", Arrays.asList("first_name = \"Bea\""));
                assertEquals(expected, manager.getRawQueryParams(false));
                manager.answerUserPrompt(key, null);
                expected.replaceValues("_xpath_query", Arrays.asList("match-all()"));
                assertEquals(expected, manager.getRawQueryParams(false));
            }
        }
    }
    private EvaluationContext sourceContext(Entry entry) {
        // The registration's submission has landed, so the device holds the patient the link carries.
        var sandbox = MockDataUtils.getStaticStorage();
        Case registered = new Case("Registered patient", "patient");
        registered.setCaseId("new-patient");
        sandbox.getCaseStorage().write(registered);
        TestInstanceInitializer initializer = new TestInstanceInitializer(sandbox) {
            @Override public InstanceRoot generateRoot(ExternalDataInstance instance) {
                if (!"commcaresession".equals(instance.getInstanceId())) return super.generateRoot(instance);
                TreeElement root = node("session", null);
                TreeElement data = node("data", null);
                data.addChild(node("case_id_new_patient_0", "new-patient"));
                root.addChild(data);
                InstanceUtils.setUpInstanceRoot(root, instance.getInstanceId(), instance.getBase());
                return new ConcreteInstanceRoot(root);
            }
        };
        Hashtable<String, DataInstance> instances = entry.getInstances(null);
        for (String id : new ArrayList<>(instances.keySet())) instances.put(id, instances.get(id).initialize(initializer, id));
        return new EvaluationContext(null, instances);
    }
    @Test public void localHydrationFetchesTheCaseAssignedByTheLink() throws Exception { hydration(false); }
    @Test public void hqHydrationFetchesTheCaseAssignedByTheLink() throws Exception { hydration(true); }
    @Test public void oldManualFrameCannotReadTheFutureSelection() throws Exception {
        for (boolean hq : new boolean[]{false, true}) {
            Entry entry = suite("before-manual-search-link", hq).getEntry("m1-f0");
            EvaluationContext context = sourceContext(entry);
            List<StackFrameStep> querySteps = new ArrayList<>();
            for (StackFrameStep step : entry.getPostEntrySessionOperations().firstElement().getStackFrameSteps()) {
                if (SessionFrame.STATE_QUERY_REQUEST.equals(step.getType())) querySteps.add(step);
            }
            assertEquals(1, querySteps.size());
            assertThrows(org.javarosa.xpath.XPathTypeMismatchException.class, () -> querySteps.get(0).defineStep(context, null));
        }
    }
    private void hydration(boolean hq) throws Exception {
        for (String scenario : new String[]{"registration-link", "hidden-link"}) {
            Entry entry = suite(scenario, hq).getEntry("m1-f0");
            EvaluationContext context = sourceContext(entry);
            StackOperation operation = entry.getPostEntrySessionOperations().firstElement();
            assertTrue(operation.isOperationTriggered(context));
            List<StackFrameStep> queries = new ArrayList<>();
            List<StackFrameStep> datums = new ArrayList<>();
            for (StackFrameStep step : operation.getStackFrameSteps()) {
                StackFrameStep defined = step.defineStep(context, null);
                if (SessionFrame.STATE_QUERY_REQUEST.equals(step.getType())) queries.add(defined);
                if (SessionFrame.STATE_UNKNOWN.equals(step.getType())) datums.add(defined);
            }
            assertEquals(1, queries.size());
            assertEquals(1, datums.size());
            assertEquals("new-patient", datums.get(0).getValue());
            assertEquals(scenario + " hq=" + hq, Collections.singletonList("new-patient"), new ArrayList<>(queries.get(0).getExtras().get("case_id")));
        }
    }

    /** A member of the targeted document's local archive, or HQ's regeneration of it. */
    private static byte[] targeted(Path document, boolean hq, String member, String hqFile) throws IOException {
        if (hq) return Files.readAllBytes(document.resolve(hqFile));
        try (ZipFile archive = new ZipFile(document.resolve("local.ccz").toFile())) {
            ZipEntry entry = archive.getEntry(member);
            assertNotNull(document + " must contain " + member, entry);
            try (InputStream input = archive.getInputStream(entry)) {
                return input.readAllBytes();
            }
        }
    }

    /** The name the worker searched for, which the inline query keeps beside its results. */
    private static final String SEARCHED_NAME = "Lake";

    /** What an inline search returned, as Core's session holds it under {@code results:inline}: the patients
     * found, each with its district, and one case HQ adds to show a related detail; and what the worker searched
     * for, under {@code search-input:results:inline}, which the query step keeps beside the results
     * (QueryScreen.updateSession, VirtualInstances.buildSearchInputInstance). */
    private static final class SearchResults extends TestInstanceInitializer {
        final List<String> found;
        SearchResults(List<String> found) {
            super(MockDataUtils.getStaticStorage());
            this.found = found;
        }
        @Override public InstanceRoot generateRoot(ExternalDataInstance instance) {
            String id = instance.getInstanceId();
            TreeElement root;
            if (id.equals("search-input:results:inline")) {
                root = node("input", null);
                TreeElement field = node("field", SEARCHED_NAME);
                field.setAttribute(null, "name", "patient_name");
                root.addChild(field);
            } else if (id.startsWith("search-input:")) {
                return new ConcreteInstanceRoot(null);
            } else if (id.equals("commcaresession")) {
                /* A device's session holds the chosen case and its context (device id, app version, user),
                 * which the form's metadata reads when it opens. */
                SessionFrame frame = new SessionFrame();
                frame.pushStep(new StackFrameStep(SessionFrame.STATE_DATUM_VAL, "case_id", "patient-lake"));
                root = SessionInstanceBuilder.getSessionInstance(frame, "device", "1", 0L, "worker", "worker-id",
                        new Hashtable<>(), "400", "en");
            } else if (id.equals("results:inline")) {
                root = node("results", null);
                int index = 0;
                for (String caseId : found) {
                    TreeElement result = new TreeElement("case", index++);
                    result.setAttribute(null, "case_id", caseId);
                    result.setAttribute(null, "case_type", "patient");
                    result.setAttribute(null, "status", "open");
                    result.addChild(node("district", caseId.substring("patient-".length())));
                    root.addChild(result);
                }
                TreeElement related = new TreeElement("case", index);
                related.setAttribute(null, "case_id", "household-1");
                related.setAttribute(null, "case_type", "household");
                related.setAttribute(null, "status", "open");
                related.addChild(node("commcare_is_related_case", "true"));
                root.addChild(related);
            } else return super.generateRoot(instance);
            InstanceUtils.setUpInstanceRoot(root, id, instance.getBase());
            return new ConcreteInstanceRoot(root);
        }
    }

    /**
     * A form a search opens reads what that search found ({@code targeted-inline-search-reads}): "Check in"
     * counts the patients behind the related-case exclusion, reads the chosen patient's district from its own
     * result and starts a hidden value from what the worker searched for, and its after-submit link fires only
     * when the search found more than one, on the local archive and on HQ's regenerated form and hand-assembled
     * suite.
     */
    @Test public void formReadsTheResultsItsSearchReturned() throws Exception {
        Path document = SessionReadAssertions.targeted("search", "targeted-inline-search-reads");
        // The witness runs search first, so it declares Web Apps only and Nova makes no local archive of it: the
        // step copies local.ccz only for a document that declares Android. HQ's regenerated forms and suite are
        // read always, since Core is the engine Web Apps runs them on.
        boolean[] sides = Files.exists(document.resolve("local.ccz")) ? new boolean[]{false, true} : new boolean[]{true};
        for (boolean hq : sides) for (List<String> found : Arrays.asList(
                Arrays.asList("patient-north", "patient-lake"), Collections.singletonList("patient-lake"))) {
            SearchResults results = new SearchResults(found);
            FormDef form = XFormUtils.getFormFromInputStream(
                    new ByteArrayInputStream(targeted(document, hq, "modules-0/forms-0.xml", "hq.0.xml")));
            form.initialize(true, results);
            String where = found + " hq=" + hq;
            assertEquals(where, String.valueOf(found.size()), ExprEvalUtils.xpathEval(form.getEvaluationContext(), "string(/data/found)"));
            assertEquals(where, "lake", ExprEvalUtils.xpathEval(form.getEvaluationContext(), "string(/data/district)"));
            // A form of a module that opens on its search reads what the worker searched for.
            assertEquals(where, SEARCHED_NAME, ExprEvalUtils.xpathEval(form.getEvaluationContext(), "string(/data/searched)"));
            Entry entry = new ReadOnlyParser(new ByteArrayInputStream(targeted(document, hq, "suite.xml", "hq.suite.xml")))
                    .parse().getEntry("m0-f0");
            Hashtable<String, DataInstance> instances = entry.getInstances(null);
            for (String id : new ArrayList<>(instances.keySet())) instances.put(id, instances.get(id).initialize(results, id));
            StackOperation link = entry.getPostEntrySessionOperations().firstElement();
            assertEquals(where, found.size() > 1, link.isOperationTriggered(new EvaluationContext(null, instances)));
        }
    }
}
