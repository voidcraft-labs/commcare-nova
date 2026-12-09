package nova.compatibility;

import java.io.*;
import java.util.*;
import org.commcare.cases.model.Case;
import org.commcare.cases.model.CaseIndex;
import org.commcare.data.xml.VirtualInstances;
import org.commcare.session.*;
import org.commcare.suite.model.*;
import org.commcare.test.utilities.TestInstanceInitializer;
import org.commcare.util.CommCarePlatform;
import org.commcare.util.mocks.*;
import org.commcare.xml.SuiteParser;
import org.javarosa.core.model.condition.EvaluationContext;
import org.javarosa.core.model.instance.*;
import org.javarosa.core.model.instance.utils.InstanceUtils;
import org.javarosa.model.xform.XPathReference;
import org.javarosa.test_utils.ExprEvalUtils;
import org.javarosa.xpath.XPathMissingInstanceException;
import org.javarosa.xpath.XPathException;
import org.junit.Test;
import static org.junit.Assert.*;

/** Actual session computed datum evaluation, beyond layout parsing. */
public class TileGroupingRuntimeTest {
 @Test public void authoredReadUsesTheNativeGroupedTileCompanion()throws Exception{
  var document=SessionReadAssertions.targeted("tile","targeted-tile-session-reads");
  for(boolean hq:new boolean[]{false,true})
   SessionReadAssertions.selectedAndGroup(document,hq);
 }
 private static final class Parser extends SuiteParser { Parser(InputStream in)throws IOException{super(in,null,"group-proof",null,true,true,false);} }
 private static final class Runtime extends TestInstanceInitializer {
  final CommCareSession session;
  final MockUserDataSandbox sandbox;
  Runtime(CommCareSession session){this(MockDataUtils.getStaticStorage(),session);}
  private Runtime(MockUserDataSandbox sandbox,CommCareSession session){
   super(sandbox);this.session=session;this.sandbox=sandbox;
   Case patient=new Case("Patient","patient");patient.setCaseId("p1");patient.setIndex(new CaseIndex("parent","household","h1"));sandbox.getCaseStorage().write(patient);
  }
  void addCase(String id, CaseIndex... indices) {
   Case row = new Case(id, "visit");
   row.setCaseId(id);
   for (CaseIndex index : indices) row.setIndex(index);
   sandbox.getCaseStorage().write(row);
  }
  @Override public InstanceRoot generateRoot(ExternalDataInstance instance){
   if(instance.getReference().startsWith(ExternalDataInstance.JR_SELECTED_ENTITIES_REFERENCE)){
    // CommCareInstanceInitializer.setupSelectedEntitiesInstance: the cases a SELECTED_ENTITIES step of the
    // frame stored (here the visit p1), and no root where no step of the frame chose several cases.
    for(StackFrameStep step:session.getFrame().getSteps())
     if(SessionFrame.STATE_MULTIPLE_DATUM_VAL.equals(step.getType()))
      return new ConcreteInstanceRoot(VirtualInstances.buildSelectedValuesInstance(instance.getInstanceId(),new String[]{"p1"}).getRoot());
    return ConcreteInstanceRoot.NULL;
   }
   if(!instance.getInstanceId().equals("commcaresession"))return super.generateRoot(instance);
   TreeElement root=SessionInstanceBuilder.getSessionInstance(session.getFrame(),"device","1",0L,"worker","worker-id",new Hashtable<>(),"400","en");
   InstanceUtils.setUpInstanceRoot(root,instance.getInstanceId(),instance.getBase());return new ConcreteInstanceRoot(root);
  }
 }
 private CommCareSession session(String resource)throws Exception{
  Suite suite;try(InputStream in=getClass().getResourceAsStream(resource)){assertNotNull(resource,in);suite=new Parser(in).parse();}
  CommCarePlatform platform=new CommCarePlatform(2,53,0);platform.registerSuite(suite);CommCareSession session=new CommCareSession(platform);session.setCommand("m0-f0");session.setEntityDatum("case_id","p1");
  assertEquals("case_id_parent_ids",session.getNeededDatum().getDataId());return session;
 }
 @Test public void retainedMissingDeclarationFailsWhenSelectionCompletes()throws Exception{
  CommCareSession session=session("/tile/before-grouped-tile-instances.suite.xml");
  try{session.setComputedDatum(session.getEvaluationContext(new Runtime(session)));fail("Missing session instance must refuse group datum");}
  catch(XPathMissingInstanceException expected){assertTrue(expected.getMessage().contains("commcaresession"));}
 }
 @Test public void currentGroupedFormEntriesResolveTheSelectedParents()throws Exception{
  for(String scenario:new String[]{"grouped-one","grouped-two","grouped-search"}){
   CommCareSession session=session("/tile/"+scenario+".suite.xml");Runtime runtime=new Runtime(session);
   session.setComputedDatum(session.getEvaluationContext(runtime));assertNull(session.getNeededDatum());
   assertEquals("h1",ExprEvalUtils.xpathEval(session.getEvaluationContext(runtime),"string(instance('commcaresession')/session/data/case_id_parent_ids)"));
  }
 }

 @Test public void listKeysAndFormValuesEvaluateAgainstNativeCaseIndexSteps() throws Exception {
  CommCareSession session = session("/tile/grouped-one.suite.xml");
  Runtime runtime = new Runtime(session);
  runtime.addCase("one", new CaseIndex("a", "household", "h1"));
  runtime.addCase("two", new CaseIndex("a", "household", "h1"),
    new CaseIndex("b", "household", "household", CaseIndex.RELATIONSHIP_EXTENSION));
  runtime.addCase("same", new CaseIndex("a", "household", "h1"),
    new CaseIndex("b", "household", "h2"));
  runtime.addCase("none");
  EvaluationContext context = session.getEvaluationContext(runtime);
  String cases = "instance('casedb')/casedb/case";

  String[][] keys = {
    {"two", "child::b[true()]/attribute::relationship", "extension"},
    {"two", "./b/./@relationship", "extension"},
    {"two", "b/@relationship[. = 'extension']", "extension"},
    {"two", "b[../../@case_type = 'visit']/@relationship", "extension"},
    {"two", "b[. = @case_type]/@relationship", "extension"},
    {"two", "b[@relationship]/@relationship", ""},
    {"two", "b[boolean(@relationship)]/@relationship", "extension"},
    {"two", "b[if(@relationship='extension',true(),false())]/@relationship", "extension"},
    {"two", "*[string-length(@case_type) > 4][1]/@relationship", "child"},
    {"two", "*[position() mod 2 = 0][1]/@relationship", "extension"},
    {"two", "b[true() or last()]/@relationship", "extension"},
    {"two", "b[false()][last()]/@relationship", ""},
    {"two", "b[contains(concat(), '')]/@relationship", "extension"},
    {"none", "b[@relationship = '']/@relationship", ""},
  };
  for (String[] row : keys) {
   String path = cases + "[@case_id = '" + row[0] + "']";
   List<TreeReference> refs = context.expandReference(XPathReference.getPathExpr(path).getReference());
   assertEquals(path, 1, refs.size());
   EvaluationContext selected = new EvaluationContext(context, refs.get(0));
   assertEquals(row[0] + " / " + row[1], row[2],
     ExprEvalUtils.xpathEval(selected, "string(./index/" + row[1] + ")"));
  }

  for (String id : new String[]{"two", "same"}) {
   String path = cases + "[@case_id = '" + id + "']";
   TreeReference ref = context.expandReference(XPathReference.getPathExpr(path).getReference()).get(0);
   EvaluationContext selected = new EvaluationContext(context, ref);
   assertEquals("child", ExprEvalUtils.xpathEval(selected, "string(./index/*[1]/@relationship)"));
   try {
    ExprEvalUtils.xpathEval(selected, "string(./index/*/@relationship[1])");
    fail("Two attributes remain after applying [1] to each connection");
   } catch (XPathException error) {
    assertTrue(error.toString(), error.getMessage().contains("more than one node"));
   }
  }
  assertEquals("child extension", ExprEvalUtils.xpathEval(context,
    "join(' ', distinct-values(" + cases + "[@case_id != 'none']/index/*/@relationship[1]))"));
  String withEmpty = (String)ExprEvalUtils.xpathEval(context,
    "join(' ', distinct-values(" + cases + "[@case_id = 'none' or @case_id = 'two']/index/b/@relationship))");
  assertTrue("Expected an empty key as well as extension: " + withEmpty,
    withEmpty.equals(" extension") || withEmpty.equals("extension "));
 }

 @Test public void scalarAndSeveralCaseCompanionsUseTheirNativeIdTests() throws Exception {
  CommCareSession session = session("/tile/grouped-one.suite.xml");
  Runtime runtime = new Runtime(session);
  runtime.addCase("compound id", new CaseIndex("parent", "household", "first-home"));
  runtime.addCase("id", new CaseIndex("parent", "household", "second-home"));
  runtime.addCase("other", new CaseIndex("parent", "household", "other-home"));
  EvaluationContext context = session.getEvaluationContext(runtime);
  String cases = "instance('casedb')/casedb/case";
  assertEquals("first-home", ExprEvalUtils.xpathEval(context,
    "join(' ', distinct-values(" + cases + "[@case_id = 'compound id']/index/parent))"));
  String inCaseOrder = (String)ExprEvalUtils.xpathEval(context,
    "join(' ', distinct-values(" + cases + "[@case_id = 'compound id' or @case_id = 'id']/index/parent))");
  assertEquals(Set.of("first-home", "second-home"), Set.of(inCaseOrder.split(" ")));
  assertEquals(inCaseOrder, ExprEvalUtils.xpathEval(context,
    "join(' ', distinct-values(" + cases + "[selected('compound id', @case_id)]/index/parent))"));
 }

 /** A menu of another case type placed under a grouped root menu: its entry carries the root's computed
  * case_id_parent_ids, which reads the root's chosen case (session/data/case_id), a datum the entry itself
  * never asks for. Formplayer (MenuSession.computeDatum) and Android (SessionNavigator.handleCompute) both
  * compute it through CommCareSession.setComputedDatum, as here. */
 private CommCareSession groupedRootChild(String scenario)throws Exception{
  Suite suite;String resource="/tile/grouped-root-child-"+scenario+".suite.xml";
  try(InputStream in=getClass().getResourceAsStream(resource)){assertNotNull(resource,in);suite=new Parser(in).parse();}
  CommCarePlatform platform=new CommCarePlatform(2,53,0);platform.registerSuite(suite);
  CommCareSession session=new CommCareSession(platform);session.setCommand("m0");return session;
 }

 @Test public void aChildMenuOfAnotherTypeOpensWhereEveryRootFormAsksForTheRootCaseFirst()throws Exception{
  CommCareSession session=groupedRootChild("one-form");Runtime runtime=new Runtime(session);
  // The root's one entry needs the chosen case and then the parent ids it carries, so the root menu collects
  // both before it lists anything.
  assertEquals(SessionFrame.STATE_DATUM_VAL,session.getNeededData(session.getEvaluationContext(runtime)));
  assertEquals("case_id",session.getNeededDatum().getDataId());
  session.setEntityDatum("case_id","p1");
  assertEquals(SessionFrame.STATE_DATUM_COMPUTED,session.getNeededData(session.getEvaluationContext(runtime)));
  assertEquals("case_id_parent_ids",session.getNeededDatum().getDataId());
  session.setComputedDatum(session.getEvaluationContext(runtime));
  assertEquals("h1",ExprEvalUtils.xpathEval(session.getEvaluationContext(runtime),"string(instance('commcaresession')/session/data/case_id_parent_ids)"));
  assertEquals(SessionFrame.STATE_COMMAND_ID,session.getNeededData(session.getEvaluationContext(runtime)));
  // The child menu's entry finds its carried parent ids already set and asks for its own case.
  session.setCommand("m1");
  assertEquals(SessionFrame.STATE_DATUM_VAL,session.getNeededData(session.getEvaluationContext(runtime)));
  assertEquals("case_id_household",session.getNeededDatum().getDataId());
  session.setEntityDatum("case_id_household","h1");
  assertEquals(SessionFrame.STATE_COMMAND_ID,session.getNeededData(session.getEvaluationContext(runtime)));
  session.setCommand("m1-f0");
  assertNull("The child menu's form opens",session.getNeededData(session.getEvaluationContext(runtime)));
 }

 @Test public void aChildMenuOfAnotherTypeCannotOpenWhereTheRootMenuAsksForNoCase()throws Exception{
  CommCareSession session=groupedRootChild("two-forms");Runtime runtime=new Runtime(session);
  // A registration beside the follow-up: the root's entries need different first datums, so the root menu
  // lists its forms and the child menu with no case chosen.
  assertEquals(SessionFrame.STATE_COMMAND_ID,session.getNeededData(session.getEvaluationContext(runtime)));
  session.setCommand("m1");
  assertEquals(SessionFrame.STATE_DATUM_COMPUTED,session.getNeededData(session.getEvaluationContext(runtime)));
  assertEquals("case_id_parent_ids",session.getNeededDatum().getDataId());
  try{
   session.setComputedDatum(session.getEvaluationContext(runtime));
   fail("The carried parent ids read a root selection no step of this session made");
  }catch(XPathException expected){
   assertTrue(expected.getMessage(),expected.getMessage().contains("/session/data/case_id which is not a valid question or value"));
  }
 }

 /** Drives the session as a worker does from the current command: each case Core asks for is given (a household
  * datum the household, any other the visit p1, several cases the visit p1 alone), and each computed datum is
  * computed, until Core asks for a command or needs nothing. */
 private static void advance(CommCareSession session,Runtime runtime)throws Exception{
  for(;;){
   String needed=session.getNeededData(session.getEvaluationContext(runtime));
   if(SessionFrame.STATE_DATUM_COMPUTED.equals(needed))session.setComputedDatum(session.getEvaluationContext(runtime));
   else if(SessionFrame.STATE_MULTIPLE_DATUM_VAL.equals(needed))session.setEntityDatum(session.getNeededDatum(),"chosen-visits");
   else if(SessionFrame.STATE_DATUM_VAL.equals(needed)){
    String id=session.getNeededDatum().getDataId();session.setEntityDatum(id,id.endsWith("household")?"h1":"p1");
   }else return;
  }
 }

 /** The submenu m1 chosen on the root's screen, then its form m1-f0: null where the form opens, else what Core
  * threw. `rootHolds` is what the root's screen asked for before it listed anything. */
 private XPathException openChildForm(String scenario,String... rootHolds)throws Exception{
  CommCareSession session=groupedRootChild(scenario);Runtime runtime=new Runtime(session);
  advance(session,runtime);
  assertEquals(SessionFrame.STATE_COMMAND_ID,session.getNeededData(session.getEvaluationContext(runtime)));
  assertEquals(scenario+": what the root asks for before it lists",
   new LinkedHashSet<>(Arrays.asList(rootHolds)),new LinkedHashSet<>(session.getData().keySet()));
  try{
   session.setCommand("m1");advance(session,runtime);
   assertEquals(SessionFrame.STATE_COMMAND_ID,session.getNeededData(session.getEvaluationContext(runtime)));
   session.setCommand("m1-f0");advance(session,runtime);
  }catch(XPathException thrown){return thrown;}
  assertNull(scenario+": the submenu's form opens",session.getNeededData(session.getEvaluationContext(runtime)));
  return null;
 }

 /** A submenu showing its form in the root's screen: m1-f0 chosen there, beside the root's own forms. */
 private XPathException openFormShownAbove(String scenario,String... rootHolds)throws Exception{
  CommCareSession session=groupedRootChild(scenario);Runtime runtime=new Runtime(session);
  advance(session,runtime);
  assertEquals(SessionFrame.STATE_COMMAND_ID,session.getNeededData(session.getEvaluationContext(runtime)));
  assertEquals(scenario+": what the root asks for before it lists",
   new LinkedHashSet<>(Arrays.asList(rootHolds)),new LinkedHashSet<>(session.getData().keySet()));
  try{
   session.setCommand("m1-f0");advance(session,runtime);
  }catch(XPathException thrown){return thrown;}
  assertNull(scenario+": the submenu's form opens",session.getNeededData(session.getEvaluationContext(runtime)));
  return null;
 }

 private static void assertCannotOpen(String scenario,XPathException thrown){
  assertNotNull(scenario+": the submenu opens, so Nova's refusal is wider than the failure",thrown);
  assertTrue(thrown.getMessage(),thrown.getMessage().contains("/session/data/case_id which is not a valid question or value"));
 }

 private static void assertSeveralCannotOpen(String scenario,XPathException thrown){
  assertNotNull(scenario+": the submenu opens, so Nova's refusal is wider than the failure",thrown);
  assertTrue(thrown.toString(),thrown instanceof XPathMissingInstanceException);
  assertTrue(thrown.getMessage(),thrown.getMessage().contains("instance(selected_cases)/results/value has not been loaded"));
 }

 // The boundaries of NESTED_MENU_GROUPED_ROOT_CASE_NOT_CHOSEN, each named in groupedRootChildFixture.ts.

 @Test public void aRegistrationFirstCarriesNoGroupSoTheSubmenuOpens()throws Exception{
  // The root's first form chooses no case, so HQ's alignment carries only its new case's uuid() datum.
  assertNull(openChildForm("registration-first"));
 }

 @Test public void aSurveyBesideTheFollowUpKeepsTheRootFormsFirstSoTheSubmenuCannotOpen()throws Exception{
  assertCannotOpen("survey-beside",openChildForm("survey-beside"));
 }

 @Test public void aCaseListEntryBesideTheFollowUpStillHasTheRootChooseItsCase()throws Exception{
  // Both entries need case_id first, so the root asks for it; the case list entry needs nothing after it, so
  // the group's parents are left for the submenu's entry, which computes them over the chosen case.
  assertNull(openChildForm("case-list-root","case_id"));
 }

 @Test public void aSubmenuOfTheRootsOwnTypeChoosesTheCaseItselfAndOpens()throws Exception{
  // HQ aligns the submenu's own selection with the root's case_id, so its entry chooses it before the group.
  assertNull(openChildForm("same-type-child"));
 }

 @Test public void aSurveySubmenuCarriesTheGroupAloneAndCannotOpen()throws Exception{
  assertCannotOpen("survey-child",openChildForm("survey-child"));
 }

 @Test public void theWalkAgreesWithTheTwoDetailedScenarios()throws Exception{
  assertNull(openChildForm("one-form","case_id","case_id_parent_ids"));
  assertCannotOpen("two-forms",openChildForm("two-forms"));
 }

 @Test public void aSurveyFirstCarriesNoGroupSoTheSubmenuOpens()throws Exception{
  // The root's first form opens no case, so HQ's alignment carries nothing from it.
  assertNull(openChildForm("survey-first"));
 }

 @Test public void aSubmenuShowingItsFormInTheRootsScreenKeepsTheRootFormsFirstAndCannotOpen()throws Exception{
  // The submenu's form lists in <menu id="m0"> beside the root's follow-up and needs the carried parent ids
  // first, so the root asks for no case, and the worker meets the failure as they choose that form.
  assertCannotOpen("shown-above",openFormShownAbove("shown-above"));
  assertCannotOpen("shown-above-survey",openFormShownAbove("shown-above-survey"));
 }

 @Test public void aRootChoosingSeveralCasesAsksForThemFirstWhereEveryRootFormDoes()throws Exception{
  assertNull(openChildForm("several-one-form","selected_cases","selected_cases_parent_ids"));
 }

 @Test public void aRootChoosingSeveralCasesBesideARegistrationLeavesTheirInstanceUnloadedAndCannotOpen()throws Exception{
  assertSeveralCannotOpen("several-two-forms",openChildForm("several-two-forms"));
 }
}
