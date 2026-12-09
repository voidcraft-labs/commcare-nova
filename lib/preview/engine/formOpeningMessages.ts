/**
 * What a form's opening tells the worker when it can't open, one wording per
 * condition for the browser and the server that signs the opening. Each sits
 * beside the form screen's "Reopen form" action.
 */

/** A record the form reads didn't load, or the opening couldn't name it. */
export const FORM_RECORDS_UNLOADED =
	"We couldn't load the records this form reads. You can reopen the form to load them.";

/** The records the signed opening holds changed since the form opened. */
export const FORM_RECORDS_CHANGED =
	"The records this form opened with changed. You can reopen the form to load them again.";

/** A search the form runs as it opens didn't run, for a reason other than
 *  its answers or settings, which say their own. */
export const FORM_SEARCH_UNRUN =
	"We couldn't run the search this form reads. You can reopen the form to try again.";

/** The Search a form stands on could not run again for the edited app: its
 *  answers name a field the app's Search no longer has, the menu no longer
 *  searches for its forms, or the edited Search refuses them. */
export const STANDING_SEARCH_CHANGED =
	"This app's Search changed after you searched, so that Search can't supply this form. You can run Search again.";

/** The Search a form stands on ran on an earlier version of the app, and the
 *  platform keeps the response its step got rather than running it again. */
export const SEARCH_RAN_ON_EARLIER_APP =
	"This Search ran on an earlier version of the app. You can run Search again and reopen the form.";

/** Running the Search a form stands on again for the edited app failed for a
 *  reason other than the Search itself. */
export const SEARCH_RUN_AGAIN_FAILED =
	"We couldn't run this Search again for the edited app. You can run Search again and reopen the form.";
