package nova.proof.android;

import android.app.Activity;
import android.app.Dialog;
import android.content.Intent;
import android.view.View;
import android.widget.CheckBox;

import org.commcare.CommCareApplication;
import org.commcare.activities.FormEntryActivity;
import org.commcare.activities.components.FormEntryInstanceState;
import org.commcare.activities.components.FormNavigationController;
import org.commcare.android.database.user.models.FormRecord;
import org.commcare.dalvik.R;
import org.commcare.utils.RobolectricUtil;
import org.commcare.views.QuestionsView;
import org.commcare.views.widgets.QuestionWidget;
import org.commcare.views.widgets.TriggerWidget;
import org.javarosa.core.model.data.IAnswerData;
import org.javarosa.form.api.FormEntryController;
import org.javarosa.form.api.FormEntryPrompt;
import org.json.JSONArray;
import org.json.JSONObject;
import org.kxml2.io.KXmlParser;
import org.robolectric.Shadows;
import org.robolectric.shadows.ShadowActivity;
import org.robolectric.shadows.ShadowDialog;
import org.robolectric.shadows.ShadowLooper;

import java.lang.reflect.Method;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * What Android's form entry does with the form home opened, from its first screen to its save.
 *
 * Its header and title as FormEntryActivity gives them and the name it would save the form under; then each
 * screen FormEntryActivityUIController.showNextView moves to, with the questions on it as its own widgets show
 * them. Each question is answered from the lane's answer table (Answers): the answer is given to the form's
 * own controller, the first of the table's values the form's constraints take, and the screen is drawn again
 * from the form, so each widget shows the answer and it is the widget's own reading of it that the next step
 * saves (FormEntryActivity.saveAnswersForCurrentScreen). A repeat's "add another?" dialog is answered by its
 * own choices: a row is added while the table asks for one, then the dialog's last choice leaves the repeat.
 *
 * At the form's end the worker's finish button is pressed (triggerUserFormComplete) and the form is saved by the
 * app's own save task, which applies its case blocks to the device as it does (FormRecord
 * .updateAndProcessRecord): what the record is called and holds and the cases the device then holds are read,
 * and home is handed the result. A walk that cannot
 * leave a screen (a required question the table has no answer for, a constraint none of its values meets, an
 * alert) ends there, with what the screen shows; and one a form brings back to a repeat's dialog it declined,
 * with the form's data as it was, ends at that dialog ("cycle"): the form cannot be left that way. A form that
 * shows MAX_SCREENS screens with neither is one the reader cannot answer for, and the request fails.
 */
final class Forms {
    /**
     * The screens a form may show before the reader gives up on it as one that never ends (Formplayer's walk
     * gives up at the same count, proof/formplayer/walk.py, MAX_SCREENS). The corpus's longest form ends well
     * within it; a form that reaches it has an end the reader did not see, so reaching it is the reader's
     * failure, which fails the request by name, and never an end a record holds (FormNeverEnds).
     */
    static final int MAX_SCREENS = 400;

    /** A form that showed MAX_SCREENS screens without ending: the reader cannot answer the request. */
    static final class FormNeverEnds extends Screens.WalkNeverEnds {
        FormNeverEnds(String message) {
            super(message);
        }
    }

    private Forms() {
    }

    /**
     * The last second, on the device's own clock, in which the last form opened may have been given its answer
     * file; none since the device was made.
     */
    static long openedIn = -1;

    /**
     * Opens the form home started. Android keeps a form's answers in a file named by the form's own file and
     * the second its load finished in (FormEntryInstanceState.initFormRecordPath, from
     * FormEntryActivity.loadingComplete), so two forms whose files share a name (forms-0.xml of two menus, or
     * one form a walk opens again) given their files in one second would share one file, the second saved over
     * the first under another key. A worker opens no two forms in a second; the reader waits until a second
     * after the one in which the last form's load had finished.
     */
    static FormEntryActivity open(Intent started) throws InterruptedException {
        while (System.currentTimeMillis() / 1000 <= openedIn) {
            Thread.sleep(1000 - System.currentTimeMillis() % 1000 + 5);
        }
        // Shown in its window as a device shows it: a widget that keeps its answer outside the form (a media
        // question's file) reads it back from the form only once its view is shown (MediaWidget
        // .onVisibilityChanged), so a screen drawn again in a window never shown would save the question empty.
        FormEntryActivity activity = Opened.build(FormEntryActivity.class, started)
                .create().start().resume().visible().get();
        // The activity loads its form on a task (FormLoaderTask) it may start from a message the main looper runs
        // only as it idles, after the first wait for the current task has passed: one wait read the form as never
        // loaded on a loaded runner, and the walk then saved fewer forms. Settled as a save is.
        settle(activity);
        // The load has finished by now, and with it the naming of the form's answer file.
        openedIn = System.currentTimeMillis() / 1000;
        return activity;
    }

    static boolean read(Intent started, JSONObject step, ShadowActivity home) throws Exception {
        FormEntryActivity activity = open(started);
        JSONObject form = new JSONObject();
        step.put("form", form);
        if (FormEntryActivity.mFormController == null) {
            form.put("loaded", false);
            form.put("alert", Screens.orNull(Views.alert(activity)));
            return false;
        }
        form.put("loaded", true);
        describe(activity, started, form);
        if (views) {
            // Read the holder the activity's breadcrumb bar installed. Its
            // own information button opens and closes the inline detail.
            Views.fillScreen(activity);
            View context = activity.findViewById(R.id.com_tile_holder_frame);
            if (context != null && context.isShown()) {
                JSONObject tile = new JSONObject();
                form.put("caseContext", tile);
                tile.put("values", Views.texts(context));
                View info = activity.findViewById(R.id.com_tile_holder_btn_open);
                boolean expands = info != null && info.isShown();
                tile.put("expands", expands);
                if (expands) {
                    info.performClick();
                    ShadowLooper.idleMainLooper();
                    Views.fillScreen(activity);
                    View detail = activity.findViewById(R.id.com_tile_holder_detail_frame);
                    tile.put("detail", Views.texts(detail));
                    info.performClick();
                    ShadowLooper.idleMainLooper();
                }
            }
        }
        // The cases the device holds as the form opens, to say whether a form it then refuses left any mark.
        String casesBefore = Cases.read().toString();
        // The records the device held as the form opened, each with its status: what this form's save and send
        // did is what changed from them (a form sent before is its own form's, under its own afterSend).
        java.util.Map<Integer, String> heldBefore = statuses();
        // What the form asks the device for as it opens (the location permission, for a form that captures
        // one).
        Screens.deviceAsks(home, form);
        // The worker allows what the form asked for, and the device gives the fix it polls for.
        Sensors.allow(activity, form);

        Object controller = Screens.field(activity, "uiController");
        org.commcare.utils.BlockingActionsManager navigation =
                (org.commcare.utils.BlockingActionsManager)Screens.field(controller, "blockingActionsManager");
        Method next = controller.getClass().getDeclaredMethod("showNextView");
        next.setAccessible(true);
        Method refresh = controller.getClass().getDeclaredMethod("refreshCurrentView", boolean.class);
        refresh.setAccessible(true);
        JSONArray screens = new JSONArray();
        form.put("screens", screens);
        Map<String, Integer> added = new HashMap<>();
        // Each repeat's dialog the walk declined, with the form's data as it declined.
        java.util.Set<String> declined = new java.util.HashSet<>();
        String before = null;
        String ended = null;
        for (int count = 0; ; count++) {
            settle(activity);
            if (activity.isFinishing()) {
                // The form ended itself: a form with no question left to show is saved without a finish
                // button (FormEntryActivityUIController.showNextView), as is one a repeat's dialog ended.
                ended = "finished";
                break;
            }
            JSONObject screen = screen(activity);
            if (count >= MAX_SCREENS) {
                throw new FormNeverEnds("The form " + form.opt("title") + " (" + step.opt("session") + ") showed "
                        + count + " screens without ending, and is now at " + screen.opt("event") + " "
                        + screen.opt("index") + "; the reader cannot say how it ends, and no record may hold the"
                        + " part of it the reader saw as the whole. If the form is this long, raise"
                        + " Forms.MAX_SCREENS (and Formplayer's, proof/formplayer/walk.py); if it loops, the walk's"
                        + " answers never leave a repeat or a screen.");
            }
            screens.put(screen);
            String event = screen.getString("event");
            String now = event + " " + screen.getString("index");
            if (event.equals("END_OF_FORM")) {
                // At its end and not saved: what holds it is on the screen.
                ended = "end unsaved";
                break;
            }
            if (!screen.isNull("alert")) {
                // An alert holds the screen, a repeat's among them: a save the form refused as the worker left
                // its last repeat shows its alert where the repeat's dialog was.
                ended = "alert";
                break;
            }
            if (event.equals("PROMPT_NEW_REPEAT")) {
                // The dialog Android shows at a repeat: go back, add a row, leave the repeat, each a button of
                // its own (HorizontalPaneledChoiceDialog), pressed as a worker presses it.
                android.widget.Button[] choices = choices();
                if (choices == null) {
                    ended = "repeat prompt without its dialog";
                    break;
                }
                JSONArray offered = new JSONArray();
                for (android.widget.Button choice : choices) {
                    offered.put(String.valueOf(choice.getText()));
                }
                screen.put("choices", offered);
                String repeat = String.valueOf(FormEntryActivity.mFormController.getFormIndex().getReference()
                        .genericize());
                int rows = added.getOrDefault(repeat, 0);
                boolean add = rows < Answers.repeatsToAdd();
                if (!add && !declined.add(now + "\u0000" + data())) {
                    // The form has brought the worker back to a dialog they declined, with nothing of its data
                    // changed: declining again brings them back again, so the form cannot be left this way. A
                    // form's end that shows no screen does it (FormEntryActivityUIController.showNextView, at
                    // EVENT_END_OF_FORM with a view shown, draws the current view again, which steps back from
                    // the repeat's prompt to the question before it).
                    ended = "cycle";
                    break;
                }
                added.put(repeat, rows + 1);
                screen.put("chose", String.valueOf(choices[add ? 1 : 2].getText()));
                choices[add ? 1 : 2].performClick();
                RobolectricUtil.flushBackgroundThread(activity);
                ShadowLooper.idleMainLooper();
                before = null;
                continue;
            }
            if (now.equals(before)) {
                if (done(activity)) {
                    // Next reached the form's end, and Android drew the screen before it again
                    // (FormEntryActivityUIController.showNextView, refreshCurrentView at EVENT_END_OF_FORM): the
                    // answers it saved leave nothing after this screen, so the worker is shown the finish button.
                    screen.put("redrawn", true);
                    ended = "end";
                    break;
                }
                screen.put("held", true);
                ended = "held";
                break;
            }
            before = now;
            int outcome = answer(activity, screen);
            if (outcome == ADVANCED) {
                // The screen's own capture moved the form on; the next turn reads where it went.
                before = null;
                continue;
            }
            if (outcome == ANSWERED) {
                refresh.invoke(controller, false);
                ShadowLooper.idleMainLooper();
                screen.put("shown", questions(activity));
            }
            // DateWidget and other live controls debounce their edit. Android
            // ignores Next until its own blocking-action queue has completed.
            // Run only the queued work until the worker can actually go on.
            ShadowLooper main = ShadowLooper.getShadowMainLooper();
            for (int pending = 0; navigation.isBlocked(); pending++) {
                if (main.getNextScheduledTaskTime().isZero() || pending == 1024) {
                    throw new AssertionError("Android navigation remains blocked after editing " + now);
                }
                main.runToNextTask();
            }
            if (done(activity)) {
                // The form's last screen: Android shows the worker its finish button there, and never a screen
                // of the form's end.
                ended = "end";
                break;
            }
            next.invoke(controller);
            RobolectricUtil.flushBackgroundThread(activity);
            ShadowLooper.idleMainLooper();
        }
        form.put("ended", ended);
        if (ended.equals("end") && !activity.isFinishing()) {
            // The worker's finish button, which the form shows at its end.
            View finish = ((Activity)activity).findViewById(R.id.nav_btn_finish);
            form.put("finishShown", finish != null && finish.getVisibility() == View.VISIBLE);
            if (finish != null) {
                finish.performClick();
            }
            settle(activity);
            if (views && !activity.isFinishing() && activity.getODKView() != null) {
                // What the screen shows where Android did not take the finish (a message for an answer).
                form.put("afterFinish", Views.describe(activity.getODKView()));
            }
        }
        JSONObject saved = new JSONObject();
        form.put("saved", saved);
        ShadowActivity shadow = Shadows.shadowOf((Activity)activity);
        saved.put("finishing", activity.isFinishing());
        saved.put("alert", Screens.orNull(Views.alert(activity)));
        if (!activity.isFinishing()) {
            // The device did not save the form. Whether anything of it was applied all the same: Android
            // processes a form's case blocks in one transaction (FormRecord.updateAndProcessRecord), so the
            // device should hold the cases it held as the form opened. The form is left as the worker's back
            // button and "do not save" leave it, so home is where it was.
            Device.dirty = true;
            saved.put("records", changedSince(heldBefore));
            JSONArray held = Cases.read();
            saved.put("cases", held);
            saved.put("casesAsTheFormOpened", held.toString().equals(casesBefore));
            return false;
        }
        saved.put("resultCode", shadow.getResultCode());
        FormRecord savedRecord = CommCareApplication.instance().getCurrentSessionWrapper().getFormRecord();
        if (savedRecord != null && savedRecord.getDescriptor() != null) {
            saved.put("descriptor", savedRecord.getDescriptor());
        }
        // The save applied the form's case blocks to the device (FormRecord.updateAndProcessRecord): the form's
        // record and the cases the device now holds, read before home is handed the result.
        Device.dirty = true;
        saved.put("records", changedSince(heldBefore));
        saved.put("cases", Cases.read());
        java.util.Map<Integer, String> heldSaved = statuses();
        home.receiveResult(started, shadow.getResultCode(), shadow.getResultIntent());
        ShadowLooper.idleMainLooper();
        if (Device.served()) {
            // Home sends a form it was handed complete (HomeScreenBaseActivity.processReturnFromFormEntry starts
            // its FormAndDataSyncer's ProcessAndSendTask), posting it where the profile says (the PostURL,
            // FormSubmissionHelper) with the worker's credentials. What the device holds of each record once the
            // send has ended: a record HQ took is no longer unsent.
            Device.settle();
            saved.put("afterSend", sent(heldSaved));
        }
        return shadow.getResultCode() == Activity.RESULT_OK;
    }

    /**
     * The title of each message CommCare holds for the worker's notification, as a navigation leaves them
     * (CommCareNoficationManager.reportNotificationMessage: a form its processing quarantines posts "Problem
     * with your App", FormSubmissionHelper.handleExceptionFromFormProcessing), in the order it posted them.
     */
    static JSONArray notifications() throws Exception {
        JSONArray found = new JSONArray();
        Object pending = Screens.field(CommCareApplication.notificationManager(), "pendingMessages");
        if (pending instanceof List) {
            synchronized (pending) {
                for (Object message : (List<?>)pending) {
                    found.put(String.valueOf(
                            ((org.commcare.views.notifications.NotificationMessage)message).getTitle()));
                }
            }
        }
        return found;
    }

    /** The form's data as it stands, serialized as the form's own save serializes it. */
    static String data() throws java.io.IOException {
        return new String(new org.javarosa.model.xform.XFormSerializingVisitor()
                .serializeInstance(FormEntryActivity.mFormController.getInstance()),
                java.nio.charset.StandardCharsets.UTF_8);
    }

    /**
     * Whether the screen is the form's last for the worker, as the app's own navigation bar decides when it
     * shows the finish button (FormNavigationUI.updateNavigationCues: FormNavigationController
     * .calculateNavigationStatus, isFormDone).
     */
    private static boolean done(FormEntryActivity activity) {
        return FormNavigationController.calculateNavigationStatus(FormEntryActivity.mFormController,
                activity.getODKView()).isFormDone();
    }

    /** The form's header, its title and the name a completed save carries. */
    static void describe(FormEntryActivity activity, Intent started, JSONObject form) throws Exception {
        Method header = FormEntryActivity.class.getDeclaredMethod("getHeaderString");
        header.setAccessible(true);
        form.put("FormEntryActivity.getHeaderString", String.valueOf(header.invoke(activity)));
        form.put("title", String.valueOf(activity.getTitle()));
        FormEntryInstanceState state = (FormEntryInstanceState)Screens.field(activity, "instanceState");
        // The form's own title, and the name form entry asks a completed save to carry: what it passes its save
        // task (FormEntryActivity.triggerUserFormComplete), for the record the intent names.
        form.put("formTitle", String.valueOf(FormEntryActivity.mFormController.getFormTitle()));
        form.put("FormEntryInstanceState.getDefaultFormTitle", Screens.orNull(state.getDefaultFormTitle(
                started.getIntExtra(FormEntryActivity.KEY_FORM_RECORD_ID, -1))));
        form.put("languages", new JSONArray(FormEntryActivity.mFormController.getLanguages() == null
                ? new String[0] : FormEntryActivity.mFormController.getLanguages()));
        // The language the form opened in: the app's own language where the form holds it.
        org.javarosa.form.api.FormEntryController entry = (org.javarosa.form.api.FormEntryController)Screens.field(
                FormEntryActivity.mFormController, "mFormEntryController");
        form.put("language", Screens.orNull(entry.getModel().getLanguage()));
    }

    /** Every form record the device holds by its id, with its status. */
    static java.util.Map<Integer, String> statuses() {
        java.util.Map<Integer, String> found = new java.util.HashMap<>();
        for (FormRecord record : CommCareApplication.instance().getUserStorage(FormRecord.class)) {
            found.put(record.getID(), record.getStatus());
        }
        return found;
    }

    /** The form records that are new or whose status changed since {@code before} ({@code statuses}). */
    static JSONArray changedSince(java.util.Map<Integer, String> before) throws Exception {
        JSONArray found = new JSONArray();
        for (FormRecord record : CommCareApplication.instance().getUserStorage(FormRecord.class)) {
            if (!record.getStatus().equals(before.get(record.getID()))) {
                found.put(described(record));
            }
        }
        return found;
    }

    /**
     * What a send did to the records the device held once the form was saved ({@code before}, {@code statuses}):
     * each record whose status the send changed, by its new status, or {@code gone} where the device no longer
     * holds it (a record is sent, then kept or dropped as the saved forms setting says). Only the status: the
     * record itself is the save's.
     */
    static JSONArray sent(java.util.Map<Integer, String> before) {
        java.util.Map<Integer, String> after = statuses();
        JSONArray found = new JSONArray();
        for (Integer id : new java.util.TreeSet<>(before.keySet())) {
            String now = after.getOrDefault(id, "gone");
            if (!now.equals(before.get(id))) {
                found.put(now);
            }
        }
        return found;
    }

    /** Every form record the device holds: its status and name, and whether the app still holds its form. */
    static JSONArray records() throws Exception {
        JSONArray found = new JSONArray();
        for (FormRecord record : CommCareApplication.instance().getUserStorage(FormRecord.class)) {
            found.put(described(record));
        }
        return found;
    }

    private static JSONObject described(FormRecord record) throws Exception {
        JSONObject entry = new JSONObject();
        entry.put("status", record.getStatus());
        entry.put("FormRecord.getDisplayName", Screens.orNull(record.getDisplayName()));
        if (record.getDescriptor() != null) {
            entry.put("descriptor", record.getDescriptor());
        }
        entry.put("AndroidCommCarePlatform.getFormDefId", CommCareApplication.instance().getCommCarePlatform()
                .getFormDefId(record.getFormNamespace()) == -1 ? "none" : "held");
        String location = metaLocation(record);
        if (location != null) {
            entry.put("metaLocation", location);
        }
        return entry;
    }

    /** The OpenRosa meta block's namespace, which holds the location a form's poll of the sensor writes. */
    private static final String META = "http://openrosa.org/jr/xforms";

    /**
     * The location the saved form holds in its meta block (what PollSensorAction wrote from the device's fix),
     * read from the record's own instance file as Android saved it (encrypted under the record's key); null
     * where the record holds no file or the form no location.
     *
     * The file is opened once, with no check before it: a record's file can go while the reader lists the
     * records. Home sends a form saved complete on a background task (HomeScreenBaseActivity
     * .processReturnFromFormEntry's startUnsentFormsTask), and a send HQ took wipes the record
     * (FormSubmissionHelper::sendForms, FormRecordCleanupTask::wipeRecord), which deletes the file before it
     * removes the record. A record found in that moment is listed as Android still holds it, with no file.
     */
    static String metaLocation(FormRecord record) throws Exception {
        if (record.getFilePath() == null) {
            return null;
        }
        java.io.InputStream saved;
        try {
            saved = org.commcare.models.encryption.EncryptionIO.getFileInputStream(
                    record.getFilePath(), new javax.crypto.spec.SecretKeySpec(record.getAesKey(), "AES"));
        } catch (java.io.FileNotFoundException gone) {
            return null;
        }
        // Use the same XML parser as Android's instance-file reader. The JVM's default DOM
        // parser rejects some valid names that Android saves and HQ receives.
        try (java.io.InputStream read = saved) {
            KXmlParser parser = new KXmlParser();
            parser.setFeature(KXmlParser.FEATURE_PROCESS_NAMESPACES, true);
            parser.setInput(read, "UTF-8");
            int metaDepth = 0;
            for (int event = parser.next(); event != KXmlParser.END_DOCUMENT; event = parser.next()) {
                if (event == KXmlParser.START_TAG) {
                    if (metaDepth == 0 && META.equals(parser.getNamespace()) && "meta".equals(parser.getName())) {
                        metaDepth = parser.getDepth();
                    } else if (metaDepth > 0 && "location".equals(parser.getName())) {
                        return parser.nextText();
                    }
                } else if (event == KXmlParser.END_TAG && parser.getDepth() == metaDepth) {
                    metaDepth = 0;
                }
            }
        }
        return null;
    }

    /** Set by the reader where a request asks for each screen's views as Android laid them out. */
    static boolean views;
    static JSONArray helpQuestions;

    private static boolean readsHelp(String reference) {
        if (helpQuestions == null) return false;
        for (int i = 0; i < helpQuestions.length(); i++) {
            if (helpQuestions.optString(i).equals(reference)) return true;
        }
        return false;
    }

    private static JSONObject openHelp(QuestionWidget widget) throws Exception {
        // QuestionWidget.addHelpPlaceholder assigns the trigger this ID.
        View trigger = widget.findViewById(847294011);
        if (trigger == null || trigger.getVisibility() != View.VISIBLE) return null;
        Dialog before = ShadowDialog.getLatestDialog();
        if (!trigger.performClick()) throw new AssertionError("Android did not handle the help button");
        ShadowLooper.idleMainLooper();
        Dialog dialog = ShadowDialog.getLatestDialog();
        if (dialog == null || dialog == before || !dialog.isShowing() || dialog.getWindow() == null) {
            throw new AssertionError("Android did not open its help dialog");
        }
        try {
            return Views.describe(dialog.getWindow().getDecorView());
        } finally {
            dialog.dismiss();
            ShadowLooper.idleMainLooper();
        }
    }

    private static JSONObject screen(FormEntryActivity activity) throws Exception {
        JSONObject found = new JSONObject();
        found.put("event", event(FormEntryActivity.mFormController.getEvent()));
        found.put("index", String.valueOf(FormEntryActivity.mFormController.getFormIndex().getReference()));
        found.put("questions", questions(activity));
        if (controls) {
            View banners = activity.findViewById(R.id.form_entry_label_layout);
            if (banners != null) found.put("banners", Views.describe(banners));
        }
        if (views && activity.getODKView() != null) {
            // Android mounts the group heading separately from the question widgets and action banners.
            View groupHeading = activity.findViewById(R.id.form_entry_group_label);
            if (groupHeading != null) found.put("groupHeading", Views.describe(groupHeading));
            found.put("view", Views.describe(activity.getODKView()));
        }
        found.put("alert", Screens.orNull(Views.alert(activity)));
        return found;
    }

    private static JSONArray questions(FormEntryActivity activity) throws Exception {
        JSONArray questions = new JSONArray();
        QuestionsView view = activity.getODKView();
        if (view != null) {
            for (QuestionWidget widget : view.getWidgets()) {
                JSONObject question = new JSONObject();
                question.put("widget", widget.getClass().getSimpleName());
                question.put("text", String.valueOf(widget.getPrompt().getLongText()));
                String reference = String.valueOf(widget.getPrompt().getIndex().getReference());
                question.put("reference", reference);
                if (readsHelp(reference)) question.put("openedHelp", Screens.orNull(openHelp(widget)));
                question.put("required", widget.getPrompt().isRequired());
                if (controls) {
                    question.put("control", control(widget));
                }
                // The widget's own reading of the answer the form holds. Where the form holds none, a date or
                // time widget shows the device's present moment, which no record may hold.
                if (widget.getPrompt().getAnswerValue() == null) {
                    question.put("answer", JSONObject.NULL);
                } else {
                    try {
                        IAnswerData held = widget.getAnswer();
                        question.put("answer",
                                Screens.orNull(held == null ? null : Captures.recorded(held.getDisplayText())));
                    } catch (RuntimeException raised) {
                        question.put("answerRaised", raised.getClass().getName());
                    }
                }
                questions.put(question);
            }
        }
        return questions;
    }

    /** What answering a screen did: nothing, gave an answer, or moved the form to another screen itself. */
    private static final int UNANSWERED = 0;
    private static final int ANSWERED = 1;
    private static final int ADVANCED = 2;
    /** An edit in the live widget that the worker's own Next or Finish must save. */
    private static final int EDITED_WIDGET = 3;
    /** Set by the reader where a request asks the walk to type a value the form refused (``typeRefused``). */
    static boolean typeRefused;
    /**
     * Set by the reader where a request asks the walk to enter a number keypad question's value key by key
     * (``keys``): each character is committed into the question's own box as the keypad sends it, so the box's
     * own filters decide what it keeps, and the form is given the answer the widget then holds.
     */
    static boolean keys;
    static boolean controls;

    /** Observe the native control the factory constructed, including affordances that
     * widgets of the same class show differently. Never infer these from appearance. */
    private static JSONObject control(QuestionWidget widget) throws Exception {
        JSONObject shown = new JSONObject();
        shown.put("visible", widget.getVisibility() == View.VISIBLE);
        FormEntryPrompt prompt = widget.getPrompt();
        if (prompt.getQuestion().getDynamicChoices() != null) {
            JSONArray choices = new JSONArray();
            var offered = prompt.getOldSelectChoices();
            if (offered != null) {
                for (var choice : offered) {
                    choices.put(new JSONObject().put("value", choice.getValue())
                            .put("label", prompt.getSelectChoiceText(choice)).put("index", choice.getIndex()));
                }
            }
            shown.put("choices", choices);
        }
        if (widget instanceof org.commcare.views.widgets.StringWidget) {
            android.widget.EditText input = box((org.commcare.views.widgets.StringWidget)widget);
            shown.put("masked", input.getTransformationMethod() instanceof android.text.method.PasswordTransformationMethod);
            shown.put("imeAction", input.getImeOptions() & android.view.inputmethod.EditorInfo.IME_MASK_ACTION);
            // A question under a compact group: `QuestionWidget.addToCompactLayout` puts its label and its answer
            // box side by side in one horizontal row, in the order the widget added them.
            Object compactRow = Screens.field(widget, "compactLayout");
            shown.put("compact", Boolean.TRUE.equals(Screens.field(widget, "mCompact")));
            if (compactRow instanceof android.widget.LinearLayout) {
                android.widget.LinearLayout row = (android.widget.LinearLayout)compactRow;
                JSONArray drawn = new JSONArray();
                for (int index = 0; index < row.getChildCount(); index++) {
                    View child = row.getChildAt(index);
                    JSONObject part = new JSONObject();
                    part.put("answerBox", child == input);
                    if (child instanceof android.widget.TextView && child != input) {
                        part.put("maxLines", ((android.widget.TextView)child).getMaxLines());
                    }
                    drawn.put(part);
                }
                shown.put("compactRow", drawn);
                shown.put("compactRowHorizontal", row.getOrientation() == android.widget.LinearLayout.HORIZONTAL);
            }
        }
        if (widget instanceof org.commcare.views.widgets.GridWidget ||
                widget instanceof org.commcare.views.widgets.GridMultiWidget) {
            android.widget.GridView grid = (android.widget.GridView)Screens.field(widget, "gridview");
            int width = widget.getResources().getDisplayMetrics().widthPixels;
            grid.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
            shown.put("columns", grid.getNumColumns());
            if (grid.getAdapter().getCount() > 0) {
                View tile = grid.getAdapter().getView(0, null, grid);
                shown.put("firstTile", tile.getClass().getSimpleName());
                if (tile instanceof android.widget.ImageView) {
                    shown.put("firstTileHasImage", ((android.widget.ImageView)tile).getDrawable() != null);
                }
            }
        }
        if (widget instanceof org.commcare.views.widgets.AbstractUniversalDateWidget ||
                widget instanceof org.commcare.views.widgets.DateWidget) {
            IAnswerData day = widget.getAnswer();
            shown.put("civilDay", day == null ? JSONObject.NULL : day.uncast().getString());
        }
        if (widget instanceof org.commcare.views.widgets.GregorianDateWidget) {
            shown.put("canClearDay", widget.findViewById(R.id.clear_all).getVisibility() == View.VISIBLE);
        }
        if (widget instanceof org.commcare.views.widgets.TriggerWidget) {
            android.widget.TextView label = (android.widget.TextView)Screens.field(widget, "mQuestionText");
            shown.put("canCopy", label.isTextSelectable());
        }
        if (Captures.kind(widget) != null && !(widget instanceof org.commcare.views.widgets.SignatureWidget)) {
            View choose = Captures.chooser(widget);
            shown.put("canChooseFile", choose != null && choose.getVisibility() == View.VISIBLE);
        }
        return shown;
    }

    /** The box a text widget types into, the widget's own (``StringWidget.mAnswer``). */
    private static android.widget.EditText box(org.commcare.views.widgets.StringWidget widget) throws Exception {
        java.lang.reflect.Field answer = org.commcare.views.widgets.StringWidget.class.getDeclaredField("mAnswer");
        answer.setAccessible(true);
        return (android.widget.EditText)answer.get(widget);
    }

    /**
     * Enters ``value`` into a number keypad question's box one character at a time, through the box's own input
     * connection, as the keypad commits each key, then gives the form the answer the widget holds. Records what
     * was entered (``typed``), what the box kept (``kept``) and what the form took (``given``).
     */
    private static boolean keyIn(org.commcare.views.widgets.StringNumberWidget widget, FormEntryPrompt prompt,
                                 String value, JSONObject entry) throws Exception {
        android.widget.EditText box = box(widget);
        box.setText("");
        android.view.inputmethod.InputConnection connection =
                box.onCreateInputConnection(new android.view.inputmethod.EditorInfo());
        for (int at = 0; at < value.length(); ) {
            int next = value.offsetByCodePoints(at, 1);
            connection.commitText(value.substring(at, next), 1);
            at = next;
        }
        ShadowLooper.idleMainLooper();
        IAnswerData kept = widget.getAnswer();
        entry.put("typed", value);
        entry.put("kept", String.valueOf(box.getText()));
        int status = FormEntryActivity.mFormController.answerQuestion(prompt.getIndex(), kept);
        boolean taken = status == FormEntryController.ANSWER_OK;
        entry.put("given", taken && kept != null ? kept.getDisplayText() : JSONObject.NULL);
        return taken;
    }

    /** Selects a date through the calendar shown by the native widget. The
     * input contains the year, month and day printed by that calendar. */
    private static void pickDay(QuestionWidget widget, FormEntryPrompt prompt,
                                   String visible, JSONObject entry) throws Exception {
        String[] date = visible.split("-");
        if (date.length != 3) throw new IllegalArgumentException("Expected calendar year-month-day: " + visible);
        int year = Integer.parseInt(date[0]);
        int month = Integer.parseInt(date[1]);
        int day = Integer.parseInt(date[2]);
        if (widget instanceof org.commcare.views.widgets.EthiopianDateWidget) {
            String[] months = org.javarosa.xform.util.CalendarUtils.getMonthsArray("ethiopian_months");
            // Move to day one so changing month or year cannot overflow a shorter month.
            selectNumber(widget, R.id.daytxt, R.id.daydownbtn, R.id.dayupbtn, 1, 31);
            android.widget.TextView monthLabel = widget.findViewById(R.id.monthtxt);
            for (int n = 0; !months[month - 1].contentEquals(monthLabel.getText()); n++) {
                if (n >= months.length) throw new AssertionError("Calendar did not reach " + months[month - 1]);
                widget.findViewById(R.id.monthupbtn).performClick();
            }
            selectNumber(widget, R.id.yeartxt, R.id.yeardownbtn, R.id.yearupbtn, year, 150);
            selectNumber(widget, R.id.daytxt, R.id.daydownbtn, R.id.dayupbtn, day, 31);
        } else if (widget instanceof org.commcare.views.widgets.DateWidget) {
            android.widget.DatePicker picker = null;
            for (int i = 0; i < widget.getChildCount(); i++) {
                if (widget.getChildAt(i) instanceof android.widget.DatePicker) {
                    picker = (android.widget.DatePicker)widget.getChildAt(i);
                    break;
                }
            }
            if (picker == null) throw new AssertionError("No DatePicker on " + prompt.getIndex());
            picker.updateDate(year, month - 1, day);
        } else {
            throw new AssertionError("No supported calendar widget on " + prompt.getIndex());
        }
        IAnswerData selected = widget.getAnswer();
        if (selected == null) throw new AssertionError("Calendar selection gave no answer on " + prompt.getIndex());
        entry.put("calendarSelection", visible);
        entry.put("given", selected.getDisplayText());
        // The worker leaves this live picker with Next or Finish. That action asks
        // the widget for its answer and performs the native save and validation.
    }

    private static void selectNumber(QuestionWidget widget, int labelId, int previousId, int nextId,
                                     int target, int bound) {
        android.widget.TextView label = widget.findViewById(labelId);
        for (int n = 0; n <= bound; n++) {
            int current = Integer.parseInt(label.getText().toString());
            if (current == target) return;
            widget.findViewById(current < target ? nextId : previousId).performClick();
        }
        throw new AssertionError("Calendar did not reach " + target + " from " + label.getText());
    }

    /**
     * Gives each question on the screen its answer from the table, through the form's own controller: the first
     * value the form takes; a capture question its file, through its own screen (Captures).
     */
    private static int answer(FormEntryActivity activity, JSONObject screen) throws Exception {
        QuestionsView view = activity.getODKView();
        if (view == null) {
            return UNANSWERED;
        }
        boolean answered = false;
        boolean editedWidget = false;
        JSONArray given = new JSONArray();
        for (QuestionWidget widget : view.getWidgets()) {
            FormEntryPrompt prompt = widget.getPrompt();
            JSONObject entry = new JSONObject();
            entry.put("reference", String.valueOf(prompt.getIndex().getReference()));
            given.put(entry);
            if (prompt.isReadOnly()) {
                entry.put("given", JSONObject.NULL);
                continue;
            }
            if (widget instanceof TriggerWidget && Answers.named(prompt) != null) {
                // Only a named step asks us to tap or leave a checkbox. Reading the actual widget also
                // records a passive label's OK and a nonblank starting answer under an unchecked box.
                TriggerWidget trigger = (TriggerWidget)widget;
                CheckBox box = null;
                for (int i = 0; i < trigger.getChildCount(); i++) {
                    if (trigger.getChildAt(i) instanceof CheckBox) {
                        box = (CheckBox)trigger.getChildAt(i);
                    }
                }
                List<String> values = Answers.valuesFor(prompt);
                entry.put("checkbox", box != null);
                if (box != null && !values.isEmpty()) {
                    boolean check = "OK".equals(values.get(0));
                    if (check != box.isChecked()) {
                        box.performClick();
                    }
                    entry.put("checked", box.isChecked());
                }
                IAnswerData value = trigger.getAnswer();
                entry.put("given", value == null ? JSONObject.NULL : value.getDisplayText());
                int status = FormEntryActivity.mFormController.answerQuestion(prompt.getIndex(), value);
                entry.put("result", answerResult(status));
                answered |= status == FormEntryController.ANSWER_OK;
                continue;
            }
            if (AndroidAppAnswers.has(widget)) {
                answered |= AndroidAppAnswers.give(activity, widget, entry);
                continue;
            }
            if (Captures.kind(widget) != null) {
                // A capture question takes a file the worker gives through the question's own screen, never a
                // value written into the form.
                String index = String.valueOf(FormEntryActivity.mFormController.getFormIndex());
                JSONArray requested = Answers.named(prompt);
                if (requested != null && requested.length() == 0) {
                    IAnswerData existing = widget.getAnswer();
                    entry.put("kept", existing == null ? JSONObject.NULL : existing.getDisplayText());
                    continue;
                }
                answered |= Captures.give(activity, widget, entry);
                if (!index.equals(String.valueOf(FormEntryActivity.mFormController.getFormIndex()))) {
                    // Android went on to the next screen itself (a signature taken on a screen of one question).
                    entry.put("advanced", true);
                    screen.put("answered", given);
                    return ADVANCED;
                }
                continue;
            }
            if (keys && widget instanceof org.commcare.views.widgets.StringNumberWidget
                    && !Answers.valuesFor(prompt).isEmpty()) {
                answered |= keyIn((org.commcare.views.widgets.StringNumberWidget)widget, prompt,
                        Answers.valuesFor(prompt).get(0), entry);
                continue;
            }
            List<String> instructions = Answers.valuesFor(prompt);
            if (widget instanceof org.commcare.views.widgets.BarcodeWidget &&
                    !instructions.isEmpty() && instructions.get(0).startsWith("scan:")) {
                String before = String.valueOf(FormEntryActivity.mFormController.getFormIndex());
                ShadowActivity form = Shadows.shadowOf((Activity)activity);
                ShadowActivity.IntentForResult scanner = form.getNextStartedActivityForResult();
                entry.put("openedOnArrival", scanner != null);
                if (scanner == null) {
                    ((View)Screens.field(widget, "launchIntentButton")).performClick();
                    scanner = form.getNextStartedActivityForResult();
                }
                if (scanner == null) throw new AssertionError("Scan button opened no scanner");
                form.receiveResult(scanner.intent, Activity.RESULT_CANCELED, new android.content.Intent());
                ShadowLooper.idleMainLooper();
                entry.put("cancelledWithoutAnswer", prompt.getAnswerValue() == null);
                org.commcare.views.widgets.QuestionWidget current = activity.getODKView().getWidgets().stream()
                        .filter(q -> q.getPrompt().getIndex().equals(prompt.getIndex())).findFirst()
                        .orElseThrow(() -> new AssertionError("Cancellation left the scan question"));
                ((View)Screens.field(current, "launchIntentButton")).performClick();
                ShadowActivity.IntentForResult retried = form.getNextStartedActivityForResult();
                if (retried == null) throw new AssertionError("Retry opened no scanner");
                String scanned = instructions.get(0).substring("scan:".length());
                form.receiveResult(retried.intent, Activity.RESULT_OK,
                        new android.content.Intent().putExtra("SCAN_RESULT", scanned));
                ShadowLooper.idleMainLooper();
                entry.put("given", scanned);
                answered = true;
                if (!before.equals(String.valueOf(FormEntryActivity.mFormController.getFormIndex()))) {
                    entry.put("advanced", true);
                    screen.put("answered", given);
                    return ADVANCED;
                }
                continue;
            }
            Object taken = JSONObject.NULL;
            JSONArray refused = new JSONArray();
            boolean constraintRefused = false;
            List<String> values = Answers.valuesFor(prompt);
            if (widget instanceof org.commcare.views.widgets.GregorianDateWidget &&
                    values.size() == 1 && "clear-calendar".equals(values.get(0))) {
                View clear = widget.findViewById(R.id.clear_all);
                if (clear.getVisibility() != View.VISIBLE || widget.getAnswer() == null) {
                    throw new AssertionError("Expected an answered Gregorian question with a clear button");
                }
                entry.put("beforeClear", widget.getAnswer().getDisplayText());
                clear.performClick();
                ShadowLooper.idleMainLooper();
                if (widget.getAnswer() != null) throw new AssertionError("Clear retained a calendar answer");
                entry.put("given", JSONObject.NULL);
                // A newly rendered Gregorian picker with an empty answer shows today.
                // Let Next save this live, cleared picker before any widget is rebuilt.
                editedWidget = true;
                continue;
            }
            if (!values.isEmpty() && values.get(0).startsWith("calendar:") &&
                    (widget instanceof org.commcare.views.widgets.DateWidget ||
                     widget instanceof org.commcare.views.widgets.AbstractUniversalDateWidget)) {
                pickDay(widget, prompt, values.get(0).substring("calendar:".length()), entry);
                editedWidget = true;
                continue;
            }
            for (String value : values) {
                int status;
                try {
                    status = FormEntryActivity.mFormController.answerQuestion(prompt.getIndex(),
                            Answers.answerData(prompt, value));
                } catch (RuntimeException raised) {
                    refused.put(value + ": " + raised.getClass().getSimpleName());
                    continue;
                }
                if (status == FormEntryController.ANSWER_OK) {
                    taken = value;
                    answered = true;
                    break;
                }
                constraintRefused |= status == FormEntryController.ANSWER_CONSTRAINT_VIOLATED;
                refused.put(value + ": " + answerResult(status));
            }
            if (refused.length() > 0) {
                entry.put("refused", refused);
            }
            if (taken == JSONObject.NULL && constraintRefused) {
                if (typeRefused && widget instanceof org.commcare.views.widgets.StringWidget) {
                    // The worker types the value the form refused into the question's own box and goes on, so
                    // Android itself checks it and shows the form's message for it.
                    ((org.commcare.views.widgets.StringWidget)widget).setAnswer(values.get(0));
                    entry.put("typed", values.get(0));
                    editedWidget = true;
                } else if (!typeRefused && !prompt.isRequired()) {
                    // The worker's Clear action, then the controller saving the widget's actual value. A refused
                    // attempt left the old value in the widget, including any value the form loaded from a case.
                    activity.clearAnswer(widget);
                    IAnswerData cleared = widget.getAnswer();
                    Object value = cleared == null ? JSONObject.NULL : cleared.getDisplayText();
                    int status = FormEntryActivity.mFormController.answerQuestion(prompt.getIndex(), cleared);
                    entry.put("clear", new JSONObject().put("value", value).put("result", answerResult(status)));
                    if (status == FormEntryController.ANSWER_OK) {
                        taken = value;
                        answered = true;
                    }
                }
            }
            entry.put("given", taken);
        }
        screen.put("answered", given);
        return editedWidget ? EDITED_WIDGET : answered ? ANSWERED : UNANSWERED;
    }

    private static String answerResult(int status) {
        switch (status) {
            case FormEntryController.ANSWER_OK: return "ok";
            case FormEntryController.ANSWER_CONSTRAINT_VIOLATED: return "constraint";
            case FormEntryController.ANSWER_REQUIRED_BUT_EMPTY: return "required";
            default: return "status " + status;
        }
    }

    /**
     * Waits for what the activity started on its own threads (its save task among them) and for what that posts
     * back to the main thread, until nothing is left running.
     */
    private static void settle(FormEntryActivity activity) {
        for (int turn = 0; turn < 8; turn++) {
            RobolectricUtil.flushBackgroundThread(activity);
            ShadowLooper.idleMainLooper();
        }
    }

    /** The three buttons of the choice dialog Android is showing, or null where it shows none. */
    private static android.widget.Button[] choices() {
        android.app.Dialog shown = org.robolectric.shadows.ShadowDialog.getLatestDialog();
        if (shown == null || !shown.isShowing()) {
            return null;
        }
        android.widget.Button[] found = {
                (android.widget.Button)shown.findViewById(R.id.choice_dialog_panel_1),
                (android.widget.Button)shown.findViewById(R.id.choice_dialog_panel_2),
                (android.widget.Button)shown.findViewById(R.id.choice_dialog_panel_3),
        };
        for (android.widget.Button button : found) {
            if (button == null) {
                return null;
            }
        }
        return found;
    }

    private static String event(int event) {
        switch (event) {
            case FormEntryController.EVENT_BEGINNING_OF_FORM:
                return "BEGINNING_OF_FORM";
            case FormEntryController.EVENT_END_OF_FORM:
                return "END_OF_FORM";
            case FormEntryController.EVENT_PROMPT_NEW_REPEAT:
                return "PROMPT_NEW_REPEAT";
            case FormEntryController.EVENT_QUESTION:
                return "QUESTION";
            case FormEntryController.EVENT_GROUP:
                return "GROUP";
            case FormEntryController.EVENT_REPEAT:
                return "REPEAT";
            case FormEntryController.EVENT_REPEAT_JUNCTURE:
                return "REPEAT_JUNCTURE";
            default:
                return "EVENT_" + event;
        }
    }
}
