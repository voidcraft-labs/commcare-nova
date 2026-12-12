package nova.compatibility;

import java.io.ByteArrayInputStream;
import java.io.StringReader;
import java.nio.charset.StandardCharsets;
import java.util.Date;
import org.commcare.cases.model.Case;
import org.commcare.cases.model.CaseIndex;
import org.commcare.core.parse.ParseUtils;
import org.commcare.test.utilities.CaseTestUtils;
import org.commcare.test.utilities.TestInstanceInitializer;
import org.commcare.util.mocks.MockDataUtils;
import org.commcare.util.mocks.MockUserDataSandbox;
import org.javarosa.core.model.FormDef;
import org.javarosa.core.model.FormIndex;
import org.javarosa.core.model.condition.EvaluationContext;
import org.javarosa.core.model.data.SelectOneData;
import org.javarosa.core.model.data.StringData;
import org.javarosa.core.model.instance.*;
import org.javarosa.core.model.instance.utils.InstanceUtils;
import org.javarosa.core.model.utils.test.PersistableSandbox;
import org.javarosa.core.test.FormParseInit;
import org.javarosa.form.api.FormEntryController;
import org.javarosa.form.api.FormEntryModel;
import org.javarosa.model.xform.XFormSerializingVisitor;
import org.javarosa.test_utils.ExprEvalUtils;
import org.javarosa.xform.parse.XFormParser;
import org.javarosa.xform.util.XFormUtils;
import org.junit.Test;
import static org.commcare.test.utilities.CaseTestUtils.xpathEvalAndAssert;
import static org.junit.Assert.*;

/** The exported form reads native cases. Direct XPath probes use Core's restore parser and case instance. */
public class StandardCaseReadsRuntimeTest {
 private static final String PATIENTS = "instance('casedb')/casedb/case[@case_type='patient']";
 private static final String WITHOUT_YES = PATIENTS + "[flag != 'yes']";
 private static final String FLAGS = "count(" + PATIENTS + "/flag)";

 private static MockUserDataSandbox restoredStorage(String... names) throws Exception {
  MockUserDataSandbox sandbox = MockDataUtils.getStaticStorage();
  StringBuilder xml = new StringBuilder("<OpenRosaResponse><message nature='ota_restore_success'>ok</message>"
    + "<Sync xmlns='http://commcarehq.org/sync'><restore_id>restore</restore_id></Sync>");
  for (String name : names) {
   xml.append("<case xmlns='http://commcarehq.org/case/transaction/v2' case_id='").append(name)
     .append("' date_modified='2026-04-18T12:00:00.000000Z' user_id='u-1'><create><case_type>patient</case_type>")
     .append("<case_name>").append(name).append("</case_name><owner_id>u-1</owner_id></create></case>");
  }
  byte[] restore = xml.append("</OpenRosaResponse>").toString().getBytes(StandardCharsets.UTF_8);
  ParseUtils.parseIntoSandbox(new ByteArrayInputStream(restore), sandbox, true);
  return sandbox;
 }

 private static EvaluationContext restoredPatients(String... names) throws Exception {
  return MockDataUtils.buildContextWithInstance(restoredStorage(names), "casedb", CaseTestUtils.CASE_INSTANCE);
 }

 // Resolving flag in a row predicate adds a blank child (StorageBackedChildElement.getChild).
 // A count can see it only after Core consumes the path and runs the predicate.
 @Test public void concatCountsBeforeItReadsTheFirstPathAsText() throws Exception {
  EvaluationContext context = restoredPatients("Ada");
  xpathEvalAndAssert(context, "concat(" + WITHOUT_YES + "/case_name, " + FLAGS + ")", "Ada0");
  xpathEvalAndAssert(context, FLAGS, 1.0);
 }

 @Test public void coalesceLeavesAnUnusedPathUnexpandedButEvaluatesANestedCount() throws Exception {
  EvaluationContext context = restoredPatients("Ada");
  xpathEvalAndAssert(context, "coalesce('given', " + WITHOUT_YES + "/case_name)", "given");
  xpathEvalAndAssert(context, FLAGS, 0.0);
  xpathEvalAndAssert(context, "coalesce('given', count(" + WITHOUT_YES + "))", "given");
  xpathEvalAndAssert(context, FLAGS, 1.0);
 }

 @Test public void eachMatchingRowProjectsItsFlagBeforeTheNextPredicateRuns() throws Exception {
  EvaluationContext context = restoredPatients("Ada", "Bea");
  xpathEvalAndAssert(context, "join(',', " + PATIENTS + "/case_name)", "Ada,Bea");
  // Ada contributes no flag. Bea's nested count then reads both flags, too late to change Ada's result.
  String rows = PATIENTS + "[if(case_name = 'Ada', true(), count(" + WITHOUT_YES + ") > 0)]";
  xpathEvalAndAssert(context, "count(" + rows + "/flag)", 1.0);
  xpathEvalAndAssert(context, FLAGS, 2.0);
 }

 @Test public void readingAnEarlierCaptionChangesWhichCaseOccupiesTheFirstChoice() throws Exception {
  String xml = """
    <h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="http://www.w3.org/2002/xforms"
            xmlns:xsd="http://www.w3.org/2001/XMLSchema">
      <h:head><h:title>Patient choice</h:title><model>
        <instance><data xmlns="http://nova.proof/patient-choice" version="1" uiVersion="1" name="Patient choice">
          <note/><patient/>
        </data></instance>
        <instance id="casedb" src="jr://instance/casedb"/>
        <bind nodeset="/data/note" type="xsd:string"/>
        <bind nodeset="/data/patient" type="select1"/>
      </model></h:head>
      <h:body>
        <input ref="/data/note"><label>Flagged <output value="count(instance('casedb')/casedb/case[@case_id='Ada'][flag='yes'])"/></label></input>
        <select1 ref="/data/patient"><label>Patient</label>
          <itemset nodeset="instance('casedb')/casedb/case[count(flag) = 0]">
            <label ref="case_name"/><value ref="@case_id"/><sort ref="case_name"/>
          </itemset>
        </select1>
      </h:body>
    </h:html>
    """;
  MockUserDataSandbox patients = restoredStorage("Bea", "Ada");
  FormDef form = XFormUtils.getFormFromInputStream(new ByteArrayInputStream(xml.getBytes(StandardCharsets.UTF_8)));
  form.initialize(true, new TestInstanceInitializer(patients));
  FormEntryController display = new FormEntryController(new FormEntryModel(form));
  assertEquals(FormEntryController.EVENT_QUESTION, display.stepToNextEvent());
  assertEquals("Flagged 0", display.getModel().getQuestionPrompt().getLongText());
  assertEquals(FormEntryController.EVENT_QUESTION, display.stepToNextEvent());
  var prompt = display.getModel().getQuestionPrompt();
  var shown = prompt.getSelectChoices();
  assertEquals(1, shown.size());
  assertEquals("Bea", prompt.getSelectChoiceText(shown.get(0)));
  assertEquals("Bea", shown.get(0).getValue());
  xpathEvalAndAssert(form.getEvaluationContext(), FLAGS, 1.0);

  // Resolve the submitted position on a fresh case tree before drawing the captions again.
  byte[] saved = new XFormSerializingVisitor(false).serializeInstance(form.getMainInstance());
  form.getMainInstance().cleanCache();
  XFormParser.loadXmlInstance(form, new StringReader(new String(saved, StandardCharsets.UTF_8)));
  form.initialize(false, new TestInstanceInitializer(patients));
  FormEntryController answer = new FormEntryController(new FormEntryModel(form));
  var choices = answer.getModel().getQuestionPrompt(prompt.getIndex()).getSelectChoices();
  assertEquals(2, choices.size());
  assertEquals("Ada", choices.get(0).getValue());
  assertEquals("Bea", choices.get(1).getValue());
  assertEquals(FormEntryController.ANSWER_OK,
    answer.answerQuestion(prompt.getIndex(), new SelectOneData(choices.get(0).selection())));
  xpathEvalAndAssert(form.getEvaluationContext(), "string(/data/patient)", "Ada");
 }

 // FormDef.addTriggerable merges the first and third required conditions. Triggerable.apply
 // gives both the first count, before the middle question's display condition reads flag.
 @Test public void equalRequiredConditionsShareTheFirstCountWhenTheFormOpens() throws Exception {
  String xml = """
    <h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="http://www.w3.org/2002/xforms"
            xmlns:xsd="http://www.w3.org/2001/XMLSchema">
      <h:head><h:title>Patient flags</h:title><model>
        <instance><data xmlns="http://nova.proof/shared-conditions" version="1" uiVersion="1" name="Patient flags">
          <first/><middle/><third/><last/>
        </data></instance>
        <instance id="casedb" src="jr://instance/casedb"/>
        <bind nodeset="/data/first" type="xsd:string" required="%s > 0"/>
        <bind nodeset="/data/middle" type="xsd:string" relevant="count(%s[flag = 'yes']) > 0"/>
        <bind nodeset="/data/third" type="xsd:string" required="%s > 0"/>
        <bind nodeset="/data/last" type="xsd:string" required="%s = 1"/>
      </model></h:head>
      <h:body>
        <input ref="/data/first"><label>First</label></input>
        <input ref="/data/middle"><label>Middle</label></input>
        <input ref="/data/third"><label>Third</label></input>
        <input ref="/data/last"><label>Last</label></input>
      </h:body>
    </h:html>
    """.formatted(FLAGS, PATIENTS, FLAGS, FLAGS);
  FormDef form = XFormUtils.getFormFromInputStream(new ByteArrayInputStream(xml.getBytes(StandardCharsets.UTF_8)));
  form.initialize(true, new TestInstanceInitializer(restoredStorage("Ada")));
  TreeElement data = form.getMainInstance().getRoot();
  assertFalse(data.getChild("first", 0).isRequired());
  assertFalse(data.getChild("middle", 0).isRelevant());
  assertFalse(data.getChild("third", 0).isRequired());
  assertTrue("A distinct later condition sees the blank flag", data.getChild("last", 0).isRequired());
 }

 // FormDef.createNewRepeat runs the calculation targeting seen, which also writes score.
 // A full initialization instead runs each calculation in the definition's dependency order.
 // FormDef.writeExternal/readExternal put conditions before independent calculations.
 @Test public void addingAVisitRecalculatesBothCountsAndReloadUsesTheDefinitionsOrder() throws Exception {
  String xml = """
    <h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="http://www.w3.org/2002/xforms"
            xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:jr="http://openrosa.org/javarosa">
      <h:head><h:title>Visits</h:title><model>
        <instance><data xmlns="http://nova.proof/shared-calculations" version="1" uiVersion="1" name="Visits">
          <score/><note/><reason/><after/><visits jr:template=""><details/><seen/></visits>
        </data></instance>
        <instance id="casedb" src="jr://instance/casedb"/>
        <bind nodeset="/data/score" calculate="%s"/>
        <bind nodeset="/data/note" type="xsd:string"/>
        <bind nodeset="/data/reason" type="xsd:string" relevant="count(%s[flag = 'yes']) > 0"/>
        <bind nodeset="/data/after" calculate="if(/data/note = 'Visited', %s, 0)"/>
        <bind nodeset="/data/visits/details" type="xsd:string"/>
        <bind nodeset="/data/visits/seen" calculate="%s"/>
      </model></h:head>
      <h:body>
        <input ref="/data/note"><label>Note</label></input>
        <input ref="/data/reason"><label>Reason</label></input>
        <group><label>Visits</label><repeat nodeset="/data/visits">
          <input ref="/data/visits/details"><label>Details</label></input>
        </repeat></group>
      </h:body>
    </h:html>
    """.formatted(FLAGS, PATIENTS, FLAGS, FLAGS);
  FormDef parsed = XFormUtils.getFormFromInputStream(new ByteArrayInputStream(xml.getBytes(StandardCharsets.UTF_8)));
  PersistableSandbox storage = new PersistableSandbox();
  FormDef stored = storage.deserialize(storage.serialize(parsed), FormDef.class);
  for (FormDef form : new FormDef[]{parsed, stored}) {
   String initial = form == parsed ? "0" : "1";
   form.initialize(true, new TestInstanceInitializer(restoredStorage("Ada")));
   EvaluationContext context = form.getEvaluationContext();
   xpathEvalAndAssert(context, "string(/data/score)", initial);
   xpathEvalAndAssert(context, "string(/data/after)", "0");
   xpathEvalAndAssert(context, "count(/data/visits)", 0.0);
   FormEntryController controller = new FormEntryController(new FormEntryModel(form));
   controller.jumpToIndex(FormIndex.createBeginningOfFormIndex());
   assertEquals(FormEntryController.EVENT_QUESTION, controller.stepToNextEvent());
   assertEquals(FormEntryController.ANSWER_OK, controller.answerQuestion(new StringData("Visited")));
   xpathEvalAndAssert(context, "string(/data/score)", initial);
   xpathEvalAndAssert(context, "string(/data/after)", "1");
   int next = controller.stepToNextEvent();
   if (next == FormEntryController.EVENT_GROUP) next = controller.stepToNextEvent();
   assertEquals(FormEntryController.EVENT_PROMPT_NEW_REPEAT, next);
   controller.newRepeat();
   xpathEvalAndAssert(context, "string(/data/score)", "1");
   xpathEvalAndAssert(context, "string(/data/visits/seen)", "1");

   // Formplayer reloads the answers, then calls initialize(false, ...) with a fresh case instance.
   byte[] saved = new XFormSerializingVisitor(false).serializeInstance(form.getMainInstance());
   form.getMainInstance().cleanCache();
   XFormParser.loadXmlInstance(form, new StringReader(new String(saved, StandardCharsets.UTF_8)));
   form.initialize(false, new TestInstanceInitializer(restoredStorage("Ada")));
   context = form.getEvaluationContext();
   xpathEvalAndAssert(context, "string(/data/score)", initial);
   xpathEvalAndAssert(context, "string(/data/visits/seen)", initial);
   xpathEvalAndAssert(context, "string(/data/after)", "1");
  }
 }

 private static TreeElement node(String name, String value) {
  TreeElement n = new TreeElement(name, 0);
  if (value != null) n.setValue(new StringData(value));
  return n;
 }
 @Test public void selectedAndParentMetadataReadWithoutCustomDefinitions() throws Exception {
  MockUserDataSandbox sandbox = MockDataUtils.getStaticStorage();
  for (String type : new String[]{"visit", "household"}) {
   Case record = new Case(type + " name", type);
   record.setCaseId(type + "-1"); record.setUserId(type + "-owner");
   record.setExternalId(type + "-external"); record.setClosed("household".equals(type));
   record.setDateOpened(new Date(1776427200000L)); record.setLastModified(new Date(1776513600000L));
   if ("visit".equals(type)) record.setIndex(new CaseIndex("parent", "household", "household-1"));
   sandbox.getCaseStorage().write(record);
  }
  FormDef form = new FormParseInit("/standard-case-reads/standard-case-reads.xml").getFormDef();
  form.initialize(true, new TestInstanceInitializer(sandbox) {
   @Override public InstanceRoot generateRoot(ExternalDataInstance instance) {
    if (!"commcaresession".equals(instance.getInstanceId())) return super.generateRoot(instance);
    TreeElement session = node("session", null), context = node("context", null), data = node("data", null);
    for (String key : new String[]{"deviceid", "username", "userid", "appversion"}) context.addChild(node(key, "fixture-" + key));
    context.addChild(node("drift", "0")); data.addChild(node("case_id", "visit-1"));
    session.addChild(context); session.addChild(data);
    InstanceUtils.setUpInstanceRoot(session, instance.getInstanceId(), new InstanceBase(instance.getInstanceId()));
    return new ConcreteInstanceRoot(session);
   }
  });
  for (String type : new String[]{"visit", "household"}) {
   for (String[] pair : new String[][]{{"case_id",type+"-1"},{"case_name",type+" name"},{"owner_id",type+"-owner"},{"userid",type+"-owner"},{"external_id",type+"-external"},{"status","visit".equals(type)?"open":"closed"}}) {
    assertEquals(type+"."+pair[0],pair[1],ExprEvalUtils.xpathEval(form.getEvaluationContext(),"string(/data/"+type+"_"+pair[0]+")"));
   }
   assertEquals("2026-04-17",((String)ExprEvalUtils.xpathEval(form.getEvaluationContext(),"string(/data/"+type+"_date_opened)")).substring(0,10));
   assertEquals("2026-04-18",((String)ExprEvalUtils.xpathEval(form.getEvaluationContext(),"string(/data/"+type+"_last_modified)")).substring(0,10));
  }
 }
}
