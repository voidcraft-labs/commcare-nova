package nova.proof.android;

import android.app.Activity;
import android.content.Intent;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.TextView;

import com.google.common.collect.Multimap;

import org.commcare.CommCareApplication;
import org.commcare.activities.QueryRequestActivity;
import org.commcare.android.mocks.ModernHttpRequesterMock;
import org.commcare.cases.instance.CaseInstanceTreeElement;
import org.commcare.dalvik.R;
import org.commcare.session.RemoteQuerySessionManager;
import org.commcare.utils.RobolectricUtil;
import org.javarosa.core.model.instance.ExternalDataInstance;
import org.javarosa.model.xform.DataModelSerializer;
import org.json.JSONArray;
import org.json.JSONObject;
import org.robolectric.Shadows;
import org.robolectric.shadows.ShadowActivity;
import org.robolectric.shadows.ShadowLooper;
import org.robolectric.shadows.ShadowToast;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.w3c.dom.NodeList;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Collection;
import java.util.Hashtable;
import java.util.Map;
import java.util.TreeMap;

import javax.xml.parsers.DocumentBuilderFactory;
import javax.xml.transform.OutputKeys;
import javax.xml.transform.Transformer;
import javax.xml.transform.TransformerFactory;
import javax.xml.transform.dom.DOMSource;
import javax.xml.transform.stream.StreamResult;

/**
 * What Android's search screen does with the search home opened.
 *
 * First, where the request names an answer ({@code queryAnswer}), on a screen of its own: what the screen sends
 * once every free-text prompt holds that answer and the worker presses Search
 * (QueryRequestActivity.makeQueryRequest), the errors Core's query manager holds for the prompts at that moment,
 * and what the screen shows when the server answers 400, as HQ answers a query it refuses; or, where the request
 * asks for it ({@code queryFindsNothing}), when the server answers 200 with no case, as HQ answers a search that
 * finds nothing: the toast the screen shows (QueryRequestActivity.processSuccess, {@code query.response.empty})
 * and what each prompt then holds.
 *
 * Each prompt the screen shows as a list of choices (a spinner, or a group of checkboxes) is read with its
 * items in the order the screen lists them ({@code items}), which is the order Core gives the prompt's itemset
 * (ItemsetBinding.getChoices, sorted where the itemset holds a sort).
 *
 * Then the search itself, leaving prompts as opened unless the walk names text or a spinner label for them.
 * On a served device HQ answers. Otherwise the project's test requester (ModernHttpRequesterMock) returns
 * every case of the requested types the device holds in HQ's response shape, as the Core runner does
 * (proof/core, CaseData.searchResults). Home receives the result and the walk continues to the list.
 */
final class Queries {
    /** Set by the reader for the request it is answering; null where the request names none. */
    static String answer;
    /** Set by the reader: true where the request asks the probe's search to be answered with no case. */
    static boolean findsNothing;
    static JSONObject namedAnswers;
    static JSONArray completed;
    private static final java.util.Set<String> probed = new java.util.HashSet<>();
    private static final java.util.Set<String> typedIn = new java.util.HashSet<>();

    private Queries() {
    }

    /** Reads the search screen; true where the search was answered and home was handed its result. */
    static boolean read(Intent started, JSONObject step, ShadowActivity home) throws Exception {
        JSONObject query = new JSONObject();
        step.put("query", query);
        if (answer != null && probed.add(String.valueOf(step.opt("session")))) {
            // Once a request for each search a session asks for: the walks that pass it again send it and go on.
            QueryRequestActivity probe = open(started);
            RemoteQuerySessionManager manager = manager(probe);
            if (manager != null) {
                query.put("withAnswer", withAnswer(probe, manager));
            }
        }
        JSONObject prompts = Answers.table == null ? null : Answers.table.optJSONObject("searchPrompts");
        if (prompts != null && typedIn.add(String.valueOf(step.opt("session")))) {
            // Once a session for each search: the screen as a worker leaves it after typing into every prompt.
            QueryRequestActivity typed = open(started);
            RemoteQuerySessionManager manager = manager(typed);
            if (manager != null) {
                query.put("typed", typed(typed, manager, prompts));
            }
        }
        QueryRequestActivity activity = open(started);
        RemoteQuerySessionManager manager = manager(activity);
        if (manager == null) {
            query.put("opened", false);
            return false;
        }
        query.put("opened", true);
        query.put("finishingBeforePress", activity.isFinishing());
        query.put("url", address(String.valueOf(manager.getBaseUrl())));
        JSONObject shown = new JSONObject();
        JSONObject pickerText = new JSONObject();
        for (Map.Entry<String, View> box : new TreeMap<>(boxes(activity)).entrySet()) {
            View widget = box.getValue();
            shown.put(box.getKey(), widget.getClass().getSimpleName());
            // A range has a read-only EditText filled by buildDateRangeView on
            // the real activity. Its text can differ from the manager's answer.
            if (widget instanceof EditText && !widget.isFocusable()) {
                pickerText.put(box.getKey(), ((EditText)widget).getText().toString());
            }
        }
        String storage = manager.getQueryDatum().getDataId();
        if (namedAnswers != null && namedAnswers.has(storage)) {
            query.put("openingErrors", strings(manager.getErrors()));
            JSONArray edits = namedAnswers.optJSONArray(storage);
            if (edits == null) {
                enter(activity, namedAnswers.getJSONObject(storage));
            } else {
                JSONArray states = new JSONArray();
                query.put("editStates", states);
                states.put(promptState(activity, manager));
                for (int i = 0; i < edits.length(); i++) {
                    enter(activity, edits.getJSONObject(i));
                    states.put(promptState(activity, manager));
                }
            }
            query.put("RemoteQuerySessionManager.getUserQueryValues", new JSONObject(manager.getUserQueryValues(false)));
        }
        query.put("prompts", shown);
        if (pickerText.length() != 0) query.put("pickerText", pickerText);
        query.put("items", items(activity));
        if (Forms.views) {
            // The query content as Android inflated it. Retain its own submit button separately so the
            // witness can distinguish a genuinely available search from an empty or unrelated screen.
            View content = ((Activity)activity).findViewById(android.R.id.content);
            View submit = ((Activity)activity).findViewById(R.id.request_button);
            query.put("controls", Views.describe(content));
            if (submit != null) {
                query.put("submitButton", Views.describe(submit));
            }
        }
        Multimap<String, String> params = manager.getRawQueryParams(false);
        query.put("RemoteQuerySessionManager.getRawQueryParams", params(params));

        if (!Device.served()) {
            File results = File.createTempFile("search-results", ".xml");
            Files.write(results.toPath(), searchResults(params.get("case_type")));
            String root = CommCareApplication.instance().getArchiveFileRoot().addArchiveFile(results.getParent());
            ModernHttpRequesterMock.setResponseCodes(new Integer[]{200});
            ModernHttpRequesterMock.setExpectedUrls(new String[0]);
            ModernHttpRequesterMock.setRequestPayloads(new String[]{"jr://archive/" + root + "/"
                    + results.getName()});
        }
        int toasts = ShadowToast.shownToastCount();
        pressCounted(activity, query);
        if (namedAnswers != null && namedAnswers.has(storage) && ShadowToast.shownToastCount() > toasts) {
            query.put("toast", ShadowToast.getTextOfLatestToast());
        }
        ShadowActivity shadow = Shadows.shadowOf(activity);
        query.put("finishing", activity.isFinishing());
        query.put("resultCode", shadow.getResultCode());
        TextView error = (TextView)((Activity)activity).findViewById(R.id.error_message);
        if (error.getVisibility() == View.VISIBLE) {
            query.put("errorText", String.valueOf(error.getText()));
        }
        if (!activity.isFinishing() || shadow.getResultCode() != Activity.RESULT_OK) {
            return false;
        }
        if (namedAnswers != null && namedAnswers.has(storage)) {
            // processSuccess has already installed the query's sources in the real session.
            // Ask only for frame instances, so a suite declaration cannot satisfy this check.
            org.commcare.models.AndroidSessionWrapper wrapper = CommCareApplication.instance().getCurrentSessionWrapper();
            org.javarosa.core.model.condition.EvaluationContext frame = wrapper.getRestrictedEvaluationContext(
                    wrapper.getSession().getCommand(), java.util.Collections.emptySet());
            JSONObject observed = new JSONObject();
            observed.put("query", storage);
            observed.put("submitted", new JSONObject(manager.getUserQueryValues(false)));
            JSONObject sources = new JSONObject();
            for (java.util.Iterator<String> keys = namedAnswers.keys(); keys.hasNext();) {
                String id = keys.next();
                sources.put(id, frame.getInstance(id) != null);
                sources.put("search-input:" + id, frame.getInstance("search-input:" + id) != null);
            }
            observed.put("sources", sources);
            completed.put(observed);
        }
        home.receiveResult(started, shadow.getResultCode(), shadow.getResultIntent());
        ShadowLooper.idleMainLooper();
        return true;
    }

    private static QueryRequestActivity open(Intent started) {
        QueryRequestActivity activity =
                Opened.build(QueryRequestActivity.class, started).setup().get();
        ShadowLooper.idleMainLooper();
        return activity;
    }

    private static RemoteQuerySessionManager manager(QueryRequestActivity activity) throws Exception {
        return (RemoteQuerySessionManager)Screens.field(activity, "remoteQuerySessionManager");
    }

    @SuppressWarnings("unchecked")
    private static Hashtable<String, View> boxes(QueryRequestActivity activity) throws Exception {
        return (Hashtable<String, View>)Screens.field(Screens.field(activity, "mRequestUiController"),
                "promptsBoxes");
    }

    private static void enter(QueryRequestActivity activity, JSONObject supplied) throws Exception {
        for (java.util.Iterator<String> keys = supplied.keys(); keys.hasNext();) {
            String key = keys.next();
            View widget = boxes(activity).get(key);
            String value = supplied.getString(key);
            if (widget instanceof android.widget.Spinner) {
                selectLabel((android.widget.Spinner)widget, value);
            } else {
                ((EditText)widget).setText(value);
            }
        }
        ShadowLooper.idleMainLooper();
    }

    /** Read the controls as drawn and the manager's answers separately, without refreshing either. */
    private static JSONObject promptState(QueryRequestActivity activity, RemoteQuerySessionManager manager)
            throws Exception {
        JSONObject state = new JSONObject();
        JSONObject displayed = new JSONObject();
        JSONObject checked = new JSONObject();
        for (Map.Entry<String, View> box : new TreeMap<>(boxes(activity)).entrySet()) {
            View widget = box.getValue();
            if (widget instanceof android.widget.Spinner) {
                displayed.put(box.getKey(), ((android.widget.Spinner)widget).getSelectedItem());
            } else if (widget instanceof EditText) {
                displayed.put(box.getKey(), ((EditText)widget).getText().toString());
            } else if (org.commcare.suite.model.QueryPrompt.INPUT_TYPE_CHECKBOX.equals(widget.getTag())
                    && widget instanceof android.view.ViewGroup) {
                android.view.ViewGroup group = (android.view.ViewGroup)widget;
                JSONArray labels = new JSONArray();
                for (int i = 0; i < group.getChildCount(); i++) {
                    android.widget.CheckBox row = (android.widget.CheckBox)group.getChildAt(i);
                    if (row.isShown() && row.isChecked()) labels.put(row.getText().toString());
                }
                checked.put(box.getKey(), labels);
            }
        }
        state.put("displayed", displayed);
        state.put("checked", checked);
        state.put("items", items(activity));
        state.put("answers", new JSONObject(manager.getUserQueryValues(false)));
        return state;
    }

    private static void selectLabel(android.widget.Spinner spinner, String label) {
        for (int index = 0; index < spinner.getCount(); index++) {
            if (label.equals(String.valueOf(spinner.getItemAtPosition(index)))) {
                spinner.setSelection(index);
                return;
            }
        }
        throw new IllegalArgumentException("No Search option with label " + label);
    }

    /** Each prompt shown as a list of choices, by its key, with the text of each choice in the screen's order. */
    private static JSONObject items(QueryRequestActivity activity) throws Exception {
        JSONObject found = new JSONObject();
        for (Map.Entry<String, View> box : new TreeMap<>(boxes(activity)).entrySet()) {
            View view = box.getValue();
            JSONArray listed = new JSONArray();
            if (view instanceof android.widget.Spinner) {
                android.widget.SpinnerAdapter adapter = ((android.widget.Spinner)view).getAdapter();
                for (int i = 0; adapter != null && i < adapter.getCount(); i++) {
                    listed.put(String.valueOf(adapter.getItem(i)));
                }
            } else if (view instanceof android.view.ViewGroup) {
                android.view.ViewGroup group = (android.view.ViewGroup)view;
                for (int i = 0; i < group.getChildCount(); i++) {
                    if (group.getChildAt(i) instanceof android.widget.CompoundButton) {
                        listed.put(String.valueOf(((android.widget.CompoundButton)group.getChildAt(i)).getText()));
                    }
                }
            } else {
                continue;
            }
            found.put(box.getKey(), listed);
        }
        return found;
    }

    /**
     * The worker presses Search, with how many requests HQ had answered the device just before the press and
     * just after it put in {@code record} where the device is served (Peer.sent), so a test can place every
     * search a walk sent at a press, and tell one sent as a screen opened from one a press sent.
     */
    private static void pressCounted(QueryRequestActivity activity, JSONObject record) throws Exception {
        if (Device.served()) {
            record.put("hqAnsweredBeforePress", Peer.sent());
        }
        press(activity);
        if (Device.served()) {
            record.put("hqAnsweredAfterPress", Peer.sent());
        }
    }

    private static void press(QueryRequestActivity activity) {
        Button search = (Button)((Activity)activity).findViewById(R.id.request_button);
        search.performClick();
        RobolectricUtil.flushBackgroundThread(activity);
        ShadowLooper.idleMainLooper();
    }

    private static JSONObject withAnswer(QueryRequestActivity activity, RemoteQuerySessionManager manager)
            throws Exception {
        JSONObject found = new JSONObject();
        for (View box : boxes(activity).values()) {
            if (box instanceof EditText) {
                ((EditText)box).setText(answer);
            }
        }
        ShadowLooper.idleMainLooper();
        found.put("answer", answer);
        found.put("RemoteQuerySessionManager.getErrors", strings(manager.getErrors()));
        found.put("RemoteQuerySessionManager.getRawQueryParams", params(manager.getRawQueryParams(false)));
        if (Device.served()) {
            int held = steps();
            pressCounted(activity, found);
            // A device served by HQ shows HQ's own answer.
            found.put("afterServerAnswers", shown(activity));
            back(held);
        } else if (findsNothing) {
            // With no server, the test requester answers as HQ answers a search that finds nothing: 200, and
            // HQ's search root holding no case.
            File results = File.createTempFile("search-results", ".xml");
            Files.write(results.toPath(), "<results id=\"case\"/>".getBytes(StandardCharsets.UTF_8));
            String root = CommCareApplication.instance().getArchiveFileRoot().addArchiveFile(results.getParent());
            ModernHttpRequesterMock.setResponseCodes(new Integer[]{200});
            ModernHttpRequesterMock.setExpectedUrls(new String[0]);
            ModernHttpRequesterMock.setRequestPayloads(new String[]{"jr://archive/" + root + "/"
                    + results.getName()});
            int held = steps();
            int toasts = ShadowToast.shownToastCount();
            press(activity);
            JSONObject after = shown(activity);
            after.put("toast", ShadowToast.shownToastCount() > toasts
                    ? String.valueOf(ShadowToast.getTextOfLatestToast()) : JSONObject.NULL);
            JSONObject prompts = new JSONObject();
            for (Map.Entry<String, View> box : new TreeMap<>(boxes(activity)).entrySet()) {
                if (box.getValue() instanceof EditText) {
                    EditText text = (EditText)box.getValue();
                    JSONObject prompt = new JSONObject();
                    prompt.put("text", String.valueOf(text.getText()));
                    prompt.put("enabled", text.isEnabled());
                    prompt.put("focusable", text.isFocusable());
                    prompts.put(box.getKey(), prompt);
                }
            }
            after.put("prompts", prompts);
            found.put("afterServerFindsNothing", after);
            back(held);
        } else {
            // With no server, the test requester refuses the query as HQ refuses one it cannot read.
            ModernHttpRequesterMock.setResponseCodes(new Integer[]{400});
            ModernHttpRequesterMock.setExpectedUrls(new String[0]);
            ModernHttpRequesterMock.setRequestPayloads(new String[0]);
            int held = steps();
            press(activity);
            found.put("afterServerAnswers400", shown(activity));
            back(held);
        }
        return found;
    }

    /**
     * The screen after the worker types the lane's search answers (the answer table's {@code searchPrompts}) into
     * each prompt through the screen's own views: a text box is typed into, a single select's spinner set to the
     * option, a checkbox prompt's box ticked. What each prompt was given, the errors Core's query manager then
     * holds and what the screen would send (the strings a search builds from the answers, CSQL among them).
     */
    private static JSONObject typed(QueryRequestActivity activity, RemoteQuerySessionManager manager,
                                    JSONObject answers) throws Exception {
        JSONObject found = new JSONObject();
        JSONObject given = new JSONObject();
        org.javarosa.core.util.OrderedHashtable<String, org.commcare.suite.model.QueryPrompt> needed =
                manager.getNeededUserInputDisplays();
        for (Map.Entry<String, View> box : new TreeMap<>(boxes(activity)).entrySet()) {
            org.commcare.suite.model.QueryPrompt prompt = needed.get(box.getKey());
            String input = prompt == null ? null : prompt.getInput();
            View view = box.getValue();
            if (view instanceof android.widget.Spinner) {
                int index = Integer.parseInt(answers.getString("select1"));
                android.widget.Spinner spinner = (android.widget.Spinner)view;
                if (index < spinner.getCount()) {
                    spinner.setSelection(index);
                    given.put(box.getKey(), String.valueOf(spinner.getSelectedItem()));
                } else {
                    given.put(box.getKey(), "no option " + index);
                }
            } else if (org.commcare.suite.model.QueryPrompt.INPUT_TYPE_CHECKBOX.equals(input)
                    && view instanceof android.view.ViewGroup) {
                int index = Integer.parseInt(answers.getString("checkbox"));
                android.view.ViewGroup boxes = (android.view.ViewGroup)view;
                if (index <= boxes.getChildCount()) {
                    android.widget.CheckBox tick = (android.widget.CheckBox)boxes.getChildAt(index - 1);
                    if (answers.has("checkboxSequence")) {
                        JSONArray sequence = answers.getJSONArray("checkboxSequence");
                        JSONArray observed = new JSONArray();
                        for (int i = 0; i < sequence.length(); i++) {
                            android.widget.CheckBox selected = (android.widget.CheckBox)boxes.getChildAt(sequence.getInt(i));
                            selected.performClick();
                            ShadowLooper.idleMainLooper();
                            JSONArray checked = new JSONArray();
                            for (int j = 0; j < boxes.getChildCount(); j++) {
                                android.widget.CheckBox option = (android.widget.CheckBox)boxes.getChildAt(j);
                                if (option.isChecked()) checked.put(String.valueOf(option.getText()));
                            }
                            JSONObject state = new JSONObject();
                            state.put("checked", checked);
                            state.put("sent", params(manager.getRawQueryParams(false)));
                            observed.put(state);
                        }
                        found.put("checkboxSequence", observed);
                    } else {
                        tick.performClick();
                    }
                    given.put(box.getKey(), String.valueOf(tick.getText()));
                } else {
                    given.put(box.getKey(), "no option " + index);
                }
            } else if (view instanceof EditText && view.isFocusable()) {
                ((EditText)view).setText(answers.getString("text"));
                given.put(box.getKey(), answers.getString("text"));
            } else {
                // A date range is chosen on Android's own date picker, which the walk does not open.
                given.put(box.getKey(), "not typed: " + (input == null ? view.getClass().getSimpleName() : input));
            }
            ShadowLooper.idleMainLooper();
        }
        found.put("given", given);
        found.put("RemoteQuerySessionManager.getErrors", strings(manager.getErrors()));
        found.put("RemoteQuerySessionManager.getRawQueryParams", params(manager.getRawQueryParams(false)));
        if (Device.served()) {
            // The worker presses Search: the screen sends what it built from the typed answers (CSQL among it) to
            // HQ's search view, which compiles it and answers; what the screen then shows.
            int held = steps();
            pressCounted(activity, found);
            found.put("afterServerAnswers", shown(activity));
            back(held);
        }
        return found;
    }

    /** How many steps the session's frame holds. */
    private static int steps() {
        return CommCareApplication.instance().getCurrentSessionWrapper().getSession().getFrame().getSteps().size();
    }

    /**
     * The session as it stood before a probe's search was answered: a search the server answered pushes its
     * results onto the session as a step (CommCareSession.setQueryDatum), and each such step is popped off again
     * by the session's own pop of one step (CommCareSession.popStepInCurrentSessionFrame: SessionFrame.popStep on
     * the session's frame, then CommCareSession.syncState), so the screen the walk goes on with is the one the
     * worker searched from, as before the probe. CommCareSession.getFrame hands back a copy, so it only counts.
     */
    private static void back(int held) throws Exception {
        org.commcare.session.CommCareSession session =
                CommCareApplication.instance().getCurrentSessionWrapper().getSession();
        java.lang.reflect.Method pop =
                org.commcare.session.CommCareSession.class.getDeclaredMethod("popStepInCurrentSessionFrame");
        pop.setAccessible(true);
        for (int size = steps(); size > held; ) {
            pop.invoke(session);
            int after = steps();
            if (after >= size) {
                throw new IllegalStateException("The session kept " + after + " steps after popping one of "
                        + size + ", so the walk cannot go back to the screen the worker searched from.");
            }
            size = after;
        }
    }

    /** What the search screen shows once the server answered: its error, and whether it handed home a result. */
    private static JSONObject shown(QueryRequestActivity activity) throws Exception {
        TextView error = (TextView)((Activity)activity).findViewById(R.id.error_message);
        JSONObject after = new JSONObject();
        after.put("errorShown", error.getVisibility() == View.VISIBLE);
        after.put("errorText", String.valueOf(error.getText()));
        after.put("finishing", activity.isFinishing());
        after.put("resultCode", Shadows.shadowOf(activity).getResultCode());
        return after;
    }

    /** Every case of the asked types in the device's case storage, under HQ's search root. */
    private static byte[] searchResults(Collection<String> caseTypes) throws Exception {
        ByteArrayOutputStream serialized = new ByteArrayOutputStream();
        new DataModelSerializer(serialized,
                CommCareApplication.instance().getCurrentSessionWrapper().getIIF()).serialize(
                new ExternalDataInstance(ExternalDataInstance.JR_CASE_DB_REFERENCE,
                        CaseInstanceTreeElement.MODEL_NAME), null);
        DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
        factory.setNamespaceAware(true);
        Document casedb = factory.newDocumentBuilder().parse(new ByteArrayInputStream(serialized.toByteArray()));
        Document results = factory.newDocumentBuilder().newDocument();
        Element root = results.createElement("results");
        root.setAttribute("id", "case");
        results.appendChild(root);
        NodeList children = casedb.getDocumentElement().getChildNodes();
        for (int i = 0; i < children.getLength(); i++) {
            Node child = children.item(i);
            if (child instanceof Element && "case".equals(child.getNodeName())
                    && caseTypes.contains(((Element)child).getAttribute("case_type"))) {
                root.appendChild(results.importNode(child, true));
            }
        }
        Transformer transformer = TransformerFactory.newInstance().newTransformer();
        transformer.setOutputProperty(OutputKeys.ENCODING, "UTF-8");
        transformer.setOutputProperty(OutputKeys.OMIT_XML_DECLARATION, "yes");
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        transformer.transform(new DOMSource(results), new StreamResult(out));
        return out.toString("UTF-8").getBytes(StandardCharsets.UTF_8);
    }

    private static JSONObject strings(Hashtable<String, String> table) throws Exception {
        JSONObject found = new JSONObject();
        for (Map.Entry<String, String> entry : new TreeMap<>(table).entrySet()) {
            found.put(entry.getKey(), entry.getValue());
        }
        return found;
    }

    private static JSONObject params(Multimap<String, String> params) throws Exception {
        JSONObject found = new JSONObject();
        for (String key : new java.util.TreeSet<>(params.keySet())) {
            found.put(key, new JSONArray(params.get(key)));
        }
        return found;
    }

    /** An address as written, for a record: unchanged. */
    static String address(String url) {
        return url;
    }
}
