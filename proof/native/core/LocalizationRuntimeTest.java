package nova.compatibility;
import java.io.*;
import java.util.*;
import org.commcare.suite.model.*;
import org.commcare.util.mocks.MockDataUtils;
import org.commcare.xml.SuiteParser;
import org.javarosa.core.model.*;
import org.javarosa.core.model.condition.EvaluationContext;
import org.javarosa.core.model.data.StringData;
import org.javarosa.core.model.instance.*;
import org.javarosa.core.model.instance.utils.InstanceUtils;
import org.javarosa.core.services.locale.*;
import org.javarosa.core.test.FormParseInit;
import org.javarosa.form.api.*;
import org.json.JSONArray;
import org.junit.After;
import org.junit.Test;
import static org.junit.Assert.*;

/** Actual Core locale parser, SuiteParser text resolution and form prompt APIs.
 * The fixture supplies session metadata only; no Android rendering is claimed.
 * The kept-text archive is one made for a project space whose stored keys and
 * texts would set another string than their key names if written as stored
 * (lib/commcare/__tests__/localeSmugglingFixture.ts): every line of each of its
 * app_strings.txt reads back through Core's own parser as exactly one record
 * of the compiler's table (lib/commcare/localeFile.ts::localeFileText), and
 * every string the document writes keeps the document's own text. */
public class LocalizationRuntimeTest {
 private static final String[] SCENARIOS={"bilingual","mandarin","optional","escaped","stale","prompts"};
 private InputStream resource(String name) {InputStream input=getClass().getResourceAsStream("/localization/locale-"+name);assertNotNull(name,input);return input;}
 private Hashtable<String,String> strings(String scenario,String lang,boolean hq)throws Exception {
  try(InputStream input=resource(scenario+(hq?".hq":"")+"."+lang+".strings.txt")){return LocalizationUtils.parseLocaleInput(input);}
 }
 private static String[] languages(String scenario){return "mandarin".equals(scenario)?new String[]{"en","zho","cmn-hant"}:new String[]{"es","en"};}
 private static String title(String scenario,String lang){
  if("zho".equals(lang))return "健康应用";
  if("cmn-hant".equals(lang))return "健康應用";
  if("optional".equals(scenario))return "Target-only prose";
  if("prompts".equals(scenario)||"stale".equals(scenario)||"en".equals(lang))return "Health app";
  return "escaped".equals(scenario)?"Aplicación #1\nSegunda línea":"Aplicación de salud";
 }
 private void localize(Hashtable<String,String> values,String lang){
  LocalizerManager.init(true);Localizer localizer=LocalizerManager.getGlobalLocalizer();
  localizer.addAvailableLocale(lang);localizer.registerLocaleResource(lang,new TableLocaleSource(values));localizer.setLocale(lang);
 }
 @Test public void frenchOnlyImageDescriptionLoadsFromBothDefaultLocales() throws Exception {
  for (boolean hq : new boolean[]{false, true}) {
   Hashtable<String,String> defaults = strings("image-wording", "default", hq);
   String key = null;
   for (Map.Entry<String,String> entry : defaults.entrySet()) {
    if (entry.getKey().contains(".alt_text.") && "Dossier visible".equals(entry.getValue())) {
     assertNull("Only the Results image was translated", key);
     key = entry.getKey();
    }
   }
   assertNotNull(key);
   LocalizerManager.init(true);
   Localizer localizer = LocalizerManager.getGlobalLocalizer();
   localizer.addAvailableLocale("default");
   localizer.registerLocaleResource("default", new TableLocaleSource(defaults));
   localizer.setDefaultLocale("default");
   for (String language : new String[]{"en", "fr", "es"}) {
    Hashtable<String,String> named = strings("image-wording", language, hq);
    assertEquals("fr".equals(language), named.containsKey(key));
    localizer.addAvailableLocale(language);
    localizer.registerLocaleResource(language, new TableLocaleSource(named));
    localizer.setLocale(language);
    assertEquals("Dossier visible", localizer.getText(key));
    assertEquals("\u00a0", localizer.getText(key.replace("case_short", "case_long")));
   }
   LocalizerManager.clearInstance();
  }
 }
 @After public void cleanup(){LocalizerManager.clearInstance();}
 private static final class Parser extends SuiteParser {
  Parser(InputStream input)throws IOException{super(input,null,"nova-localization",MockDataUtils.getStaticStorage().getAppFixtureStorage(),true,false,false);}
 }
 private Suite suite(String scenario,boolean hq)throws Exception{try(InputStream input=resource(scenario+(hq?".hq-suite.xml":".suite.xml"))){return new Parser(input).parse();}}
 @Test public void deliveredLocaleFilesResolveTitlesNamesAndNamedDefaults()throws Exception{
  for(String scenario:SCENARIOS)for(boolean hq:new boolean[]{false,true})for(String lang:languages(scenario)){
   Hashtable<String,String> values=strings(scenario,lang,hq);localize(values,lang);
   assertEquals(scenario+lang,title(scenario,lang),Localization.get("homescreen.title"));
   assertEquals(title(scenario,lang),Localization.get("app.display.name"));
   assertEquals(lang,Localization.get("lang.current"));
   for(String code:languages(scenario))assertEquals("en".equals(code)?"English":"es".equals(code)?"Español":"zho".equals(code)?"简体中文":"繁體中文",Localization.get(code));
   Suite suite=suite(scenario,hq);
   assertEquals("es".equals(lang)&&!"optional".equals(scenario)&&!"prompts".equals(scenario)?"Pacientes":"Patients",suite.getMenus().firstElement().getName().evaluate());
   if(!hq)sameAsDefaultExceptBlankFallbacks(scenario,languages(scenario)[0],strings(scenario,languages(scenario)[0],false),strings(scenario,"default",false));
  }
 }
 /** Nova's first language table holds the default table's own value for every key it writes, and leaves a key to
  * the default locale only where that value is blank: a named language omits a blank generated string, as HQ's
  * build does (app_strings.py::AppStringsBase.create_custom_app_strings, non_empty_only), and Core then reads the
  * default table's non-breaking space. */
 private static void sameAsDefaultExceptBlankFallbacks(String scenario,String lang,Hashtable<String,String> first,Hashtable<String,String> fallback){
  assertFalse(scenario,first.isEmpty());
  for(Map.Entry<String,String> entry:first.entrySet())assertEquals(scenario+" "+entry.getKey(),fallback.get(entry.getKey()),entry.getValue());
  for(Map.Entry<String,String> entry:fallback.entrySet())if(!first.containsKey(entry.getKey()))
   assertEquals(scenario+" "+entry.getKey()+" is left to the default locale","\u00a0",entry.getValue());
  LocalizerManager.init(true);Localizer localizer=LocalizerManager.getGlobalLocalizer();
  localizer.addAvailableLocale("default");localizer.registerLocaleResource("default",new TableLocaleSource(fallback));localizer.setDefaultLocale("default");
  localizer.addAvailableLocale(lang);localizer.registerLocaleResource(lang,new TableLocaleSource(first));localizer.setLocale(lang);
  for(Map.Entry<String,String> entry:fallback.entrySet())assertEquals(scenario+" "+entry.getKey(),entry.getValue(),localizer.getText(entry.getKey()));
  LocalizerManager.clearInstance();
 }
 private static TreeElement node(String name,String value){TreeElement n=new TreeElement(name,0);if(value!=null)n.setValue(new StringData(value));return n;}
 private static InstanceInitializationFactory environment(){return new InstanceInitializationFactory(){
  @Override public InstanceRoot generateRoot(ExternalDataInstance instance){
   if(!"commcaresession".equals(instance.getInstanceId()))throw new AssertionError(instance.getInstanceId());
   TreeElement root=node("session",null),context=node("context",null),data=node("data",null);
   for(String key:new String[]{"deviceid","username","userid","appversion"})context.addChild(node(key,"fixture-"+key));
   context.addChild(node("drift","0"));data.addChild(node("case_id_new_patient_0","new-patient"));root.addChild(context);root.addChild(data);
   InstanceUtils.setUpInstanceRoot(root,instance.getInstanceId(),new InstanceBase(instance.getInstanceId()));return new ConcreteInstanceRoot(root);
  }
 };}
 @Test public void nativeFormPromptsChangeLocaleAndKeepTargetOnlyContent()throws Exception{
  for(String scenario:SCENARIOS)for(boolean hq:new boolean[]{false,true}){
   FormParseInit parsed=new FormParseInit("/localization/locale-"+scenario+(hq?".hq.xml":".xml"));
   FormDef form=parsed.getFormDef();form.initialize(true,environment());
   assertEquals(languages(scenario)[0],form.getLocalizer().getDefaultLocale());
   for(String lang:languages(scenario)){
    form.getLocalizer().setLocale(lang);
    FormEntryController controller=parsed.getFormEntryController();controller.jumpToIndex(FormIndex.createBeginningOfFormIndex());
    int questions=0,steps=0;
    while(controller.stepToNextEvent()!=FormEntryController.EVENT_END_OF_FORM){
     if(++steps>20)throw new AssertionError("Unexpected form traversal");
     if(parsed.getFormEntryModel().getEvent()!=FormEntryController.EVENT_QUESTION)continue;
     FormEntryPrompt prompt=parsed.getFormEntryModel().getQuestionPrompt();questions++;
     String expected="zho".equals(lang)?"名称":"cmn-hant".equals(lang)?"名稱":"es".equals(lang)&&!"optional".equals(scenario)&&!"prompts".equals(scenario)?"Nombre":"Name";
     assertEquals(scenario+lang,expected,prompt.getLongText());
     if("optional".equals(scenario)&&"es".equals(lang)){
      assertEquals("Pista",prompt.getHintText());assertEquals("Ayuda",prompt.getHelpText());assertEquals("Obligatorio",prompt.getConstraintText());
     }
    }
    assertEquals(1,questions);
   }
  }
 }
 private static final String[] KEPT_TEXT_DIRECTORIES={"default","en","fra"};
 private InputStream keptText(String name){InputStream input=getClass().getResourceAsStream("/localization/kept-text."+name);assertNotNull(name,input);return input;}
 private Map<String,String> keptTable(String name)throws Exception{
  JSONArray rows;try(InputStream input=keptText(name)){rows=new JSONArray(new String(input.readAllBytes(),java.nio.charset.StandardCharsets.UTF_8));}
  Map<String,String> table=new LinkedHashMap<>();
  for(int i=0;i<rows.length();i++){JSONArray row=rows.getJSONArray(i);assertNull(name+" repeats "+row.getString(0),table.put(row.getString(0),row.getString(1)));}
  return table;
 }
 @Test public void keptTextReadsBackAsTheCompilersTableInEveryDirectory()throws Exception{
  for(String dir:KEPT_TEXT_DIRECTORIES){
   Hashtable<String,String> read;try(InputStream input=keptText(dir+".strings.txt")){read=LocalizationUtils.parseLocaleInput(input);}
   Map<String,String> table=keptTable(dir+".table.json");
   assertFalse(dir,table.isEmpty());
   assertEquals(dir,table,new HashMap<>(read));
   for(Map.Entry<String,String> own:keptTable(dir+".own.json").entrySet())assertEquals(dir+" "+own.getKey(),own.getValue(),read.get(own.getKey()));
   for(String smuggled:new String[]{"x","a"," modules.m0","\tforms.m0f0","forms.m0f0=Smuggled form"})assertFalse(dir+" "+smuggled,read.containsKey(smuggled));
  }
  assertEquals("x=y\nmodules.m0",keptTable("en.table.json").get("home.logout"));
  assertEquals("Envoyer #1",keptTable("fra.table.json").get("home.sync"));
 }
 @Test public void searchPromptChildrenResolveTheirOwnLocalizedText()throws Exception{
  for(boolean hq:new boolean[]{false,true})for(String lang:new String[]{"es","en"}){
   localize(strings("prompts",lang,hq),lang);Suite suite=suite("prompts",hq);
   Entry entry=suite.getEntry("search_command.m0");assertNotNull(entry);
   RemoteQueryDatum query=null;for(SessionDatum datum:entry.getSessionDataReqs())if(datum instanceof RemoteQueryDatum)query=(RemoteQueryDatum)datum;
   assertNotNull(query);EvaluationContext context=new EvaluationContext(null);
   QueryPrompt name=query.getUserQueryPrompts().get("case_name"),phone=query.getUserQueryPrompts().get("phone"),status=query.getUserQueryPrompts().get("status");
   assertEquals("es".equals(lang)?"Nombre y apellido":"First and last name",name.getDisplay().getHintText().evaluate(context));
   assertEquals("es".equals(lang)?"Indique un teléfono cuando falte el nombre.":"Give a phone when the name is blank.",phone.getRequiredMessage(context));
   assertEquals("Use solo letras minúsculas. Quite las comillas.",strings("prompts","es",hq).get("search_property.m0.status.validation.0.text"));
   if("es".equals(lang))assertEquals("Use solo letras minúsculas. Quite las comillas.",status.getValidationMessage(context));
  }
 }
}
