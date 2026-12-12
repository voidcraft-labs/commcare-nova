package nova.compatibility;

import java.io.ByteArrayInputStream;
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
import org.javarosa.core.model.condition.EvaluationContext;
import org.javarosa.core.model.data.StringData;
import org.javarosa.core.model.instance.*;
import org.javarosa.core.model.instance.utils.InstanceUtils;
import org.javarosa.core.test.FormParseInit;
import org.javarosa.test_utils.ExprEvalUtils;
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
