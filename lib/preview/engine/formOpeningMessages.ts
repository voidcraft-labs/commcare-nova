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
