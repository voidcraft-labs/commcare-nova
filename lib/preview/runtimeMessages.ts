import { PREVIEW_UUID_LENGTH_LIMIT } from "@/lib/domain/expression/vocabulary/uuidLength";
import type { LanguageTag } from "@/lib/domain/localization";
import type {
	RefusingAnswerType,
	SetvalueRefusalDetails,
} from "./engine/answerCast";
import type {
	PreviewDataRefusalStage,
	PreviewDataRefusalSubject,
} from "./engine/dataRefusal";

/** Platform copy is separate from an app's authored translations. Keep this
 * small catalog client/worker safe; unsupported languages fall back honestly. */
const english = {
	androidAppRegistrationSaved: "All data stored successfully",
	androidAppRegistrationFailed: "No data was stored",
	androidAppRegistrationPartial: "Failed to store some data",
	androidAppFingersScanned: "Fingerprints scanned: {count}",
	home: "Home",
	breadcrumbPath: "Show breadcrumb path",
	pageNavigation: "Page navigation",
	formGettingReady: "This form is getting ready.",
	formActivityOpened: "{worker} recently opened this form for {record}.",
	formActivitySubmitted: "{worker} recently submitted this form for {record}.",
	formActivitySameRecord: "the same record",
	formActivityStale: "Your data may have changed since your last sync.",
	searchGettingReady: "This search is getting ready.",
	retrySearchStartingDates: "Try loading starting dates again",
	answersLocked: "Answers are locked while this submission finishes.",
	freshFormStarting: "A fresh form entry is opening.",
	caseDataRefreshing: "Case data is refreshing. Your answers are still here.",
	selectedRecordLoading:
		"The selected record is loading. Answers will be available shortly.",
	formPreparing: "Nova is preparing this form. Your answers are still here.",
	repeatUpdating: "Answers are paused while this repeat updates.",

	cases: "Cases",
	case: "Case",
	thisCase: "this case",
	formCountOne: "{count} form",
	formCountMany: "{count} forms",
	caseCountOne: "{count} case",
	caseCountMany: "{count} cases",
	groupCountOne: "{count} group",
	groupCountMany: "{count} groups",
	selectedCountOne: "{count} case selected",
	selectedCountMany: "{count} cases selected",
	filterResults: "Filter results",
	filterPage: "Filter this page",
	clearFilter: "Clear the filter",
	filteredCount: "{shown} of {total}",
	onThisPage: "{count} on this page",
	countShown: "{count} shown",
	casesInGroups: "{cases} in {groups}",
	resultRange: "{start}–{end} of {total}",
	showingResults: "Showing {count}",
	resultsFound: "{count} found",
	showCaseMap: "Show map",
	hideCaseMap: "Hide map",
	caseMap: "Case locations",
	caseMapUnavailable:
		"The map could not open. You can still choose a case from the list.",
	invalidMapInformation: "Some saved map information could not be drawn.",
	showCaseAddress: "Show address",
	pageFilterScope:
		"This filter checks the {count} on this page. Go to another page to check more cases.",
	expandCaseDetails: "Show case details",
	collapseCaseDetails: "Hide case details",
	viewCaseDetails: "View details for {name}",
	continueWithCase: "Continue with {name}",
	chooseCase: "Choose {name}",
	removeCase: "Remove {name}",
	chooseCaseDetails: "To view details, select a case",
	chooseCaseContinue: "To continue, select a case",
	chooseCaseTask: "Choose what to do with this case",
	chooseCasesForm: "Choose the form to run for these cases",
	chooseCases: "Choose the cases this form should work with",
	automaticSelectionTooMany:
		"{count} cases match. This list can continue with up to {maximum}.",
	automaticSelectionFailed: "These cases could not continue automatically.",
	automaticSelectionUnavailable:
		"Go back, or narrow your search and try again.",
	chooseAllShown: "Choose all cases shown",
	reviewSelectedCases: "Review selected cases",
	selectedCases: "Selected cases",
	selectionOrder: "The form will work with these cases in this order",
	upToCases: "Up to {count}",
	selectionLimitOne: "You can choose up to {count} case",
	selectionLimitMany: "You can choose up to {count} cases",
	caseSelected: "{name} selected. {count} selected.",
	caseRemoved: "{name} removed. {count} selected.",
	selectionSkipped:
		"{count} selected. {skipped} not selected because the limit is {maximum}.",
	selectionUnavailable:
		"The selected cases could not be confirmed. You can review or clear your choices.",
	clearCaseSelection: "Clear selection",
	selectionChanged:
		"Selected cases no longer available: {count}. Review the selection before continuing.",
	selectionCheckFailed: "The selected cases could not be checked. Try again.",
	chooseAtLeastOne: "Choose at least one case to continue",
	chooseFewerOne: "Choose {count} fewer case to continue",
	chooseFewerMany: "Choose {count} fewer cases to continue",
	groupSelection:
		"Choosing a group selects its first case. The rows beneath are there to read.",
	noValue: "No value",
	callPhone: "Call {number}",
	clearSearch: "Clear search",
	searchAgain: "Search again",
	sortBy: "Sort by",
	sortedUp: "sorted up",
	sortedDown: "sorted down",
	sortPriority: "sort {priority}",
	previous: "Previous",
	resultsPages: "Results pages",
	loadingCases: "Loading cases…",
	loadingCase: "Loading this case",
	updatingCases: "Updating cases…",
	caseUnavailable: "This case is no longer available",
	chooseAnotherCase: "To choose another case, return to Results",
	caseLoadFailed: "This case didn't load",
	retryCase: "Try again to view this case",
	tryAgain: "Try again",
	signIn: "Sign in",
	signedOut: "You're signed out",
	signInCase: "To view this case, sign in again",
	signInCases: "To view these cases, sign in again",
	noPageFilterMatches: "No cases on this page match your filter",
	noFilterMatches: "No cases match your filter",
	retryPageFilter:
		"Clear the filter, try a different phrase, or check another page",
	retryFilter: "Clear the filter or try a different phrase",
	noCasesToShow: "No cases to show",
	filterAfterUnavailableCase:
		"Web Apps opens an empty list when the previous case is unavailable. You can type a filter or press Enter in the empty box to see all available cases.",
	retryResults: "Try searching again or change which cases appear in Results",
	noRelatedCases: "No related cases yet",
	chooseOtherParent: "Choose a different parent with related cases",
	createRelatedCase:
		"Choose a different parent, or create a related case for this one",
	noCasesYet: "No cases yet",
	createCase: "Create a case or add sample cases in Case data",
	askCreateCase: "Ask an app editor to create a case or add sample cases",
	noChoicesMatch: "No choices match your search",
	noSearchMatches: "No cases match your search",
	retrySearch: "Check your spelling, clear a field, or try a broader search",
	retrySearchOrRegister:
		"Check your spelling, try a broader search, or register a new case",
	noTaskCases: "No cases available for this task",
	taskCasesUnavailable:
		"Existing cases do not meet this task's conditions. They may become available as work progresses.",
	casesLoadFailed: "This case list didn't load",
	retryCases: "Try again to view cases",
	countLoadFailed: "Nova couldn't check why no cases are showing",
	retryCount:
		"Try again to check whether cases need to be created or your availability settings are hiding them",
	noSearchCases: "No cases are available for this search",
	reviewSearchAvailability:
		"Try different Search information or review Cases available in Results",
	askReviewSearchAvailability:
		"Try different Search information or ask an app editor to review Cases available",
	changeSearch: "Change Search to see Results",
	changeSearchInformation: "Change the Search information to update Results",
	searchNeedsAttention: "Search needs attention",
	searchReviewHiddenField: "You can review this hidden field in the builder.",
	searchReviewGroup: "You can review this field in",
	retrySearchInformation: "Change the Search information, then search again",
	caseSignedOut: "You're signed out, so this case's information isn't showing.",
	caseInformationFailed: "This case's information didn't load.",

	required: "This field is required",
	reviewHighlightedQuestion: "Review the highlighted question.",
	searchRequired: "Fill in this answer before searching.",
	invalid: "Invalid value",
	wholeNumber: "This question needs a whole number.",
	number: "This question needs a number.",
	integerRange:
		"The number needs to be between -2,147,483,648 and 2,147,483,647.",
	numberTooLarge: "The number is too large to save.",
	numberKeypadAnswer:
		"This answer takes digits, with an optional + or - in front and an optional decimal part.",
	date: "“{value}” isn't a date. Pick one from the calendar.",
	time: "“{value}” isn't a time yet. Enter a clock time like 2:30 PM.",
	missingTime: "Enter a clock time: this question needs both.",
	missingDate: "Pick a date: this question needs both.",
	dateTime: "“{value}” isn't a date and time.",
	refusalPreloadTitle: "This form can't open for {caseName}",
	refusalPreloadBody:
		"{caseName}'s {property} is “{value}”, which isn't {type}, so CommCare won't open this form for it. You can choose another record.",
	refusalStartingValueTitle: "This form can't open yet",
	refusalStartingValueBody:
		"The starting value of “{question}” works out to “{value}”, which isn't {type}, so CommCare won't open the form. You can change the question's starting value so it gives {type}.",
	refusalRepeatInsert:
		"A new {repeat} can't be added: the starting value of “{question}” works out to “{value}”, which isn't {type}. You can change the question's starting value so it gives {type}.",
	chooseAnotherRecord: "Choose another record",
	backToList: "Back to the list",
	answerTypeDate: "a date",
	answerTypeTime: "a time",
	answerTypeDatetime: "a date and time",
	answerTypeInt: "a whole number",
	answerTypeLong:
		"a whole number from −9,223,372,036,854,775,808 to 9,223,372,036,854,775,807",
	answerTypeBoolean: "a yes or no answer",
	refusalDateAsBoolean:
		"The calculation for “{question}” gives a date. You can compare the date with another value to get a yes or no answer, or choose a date answer type.",
	refusalEmptyCalculatedChoice:
		"The calculation for “{question}” gives a list with an empty choice. You can change the calculation to start with the first choice.",
	refusalBooleanStartingAnswer:
		"“{question}” holds a yes or no answer. CommCare can set that answer through a calculation. You can move the starting value to Calculation or choose another answer type.",
	answerTypeDecimal: "a number",
	answerTypeGeopoint: "a location",
	answerTypeChoiceList: "a list of choices without an empty selection",
	back: "Back",
	goBack: "Go back",
	backToResults: "Back to results",
	next: "Next",
	submit: "Submit",
	submitting: "Submitting",
	clear: "Clear",
	cancel: "Cancel",
	previousMonth: "Previous month",
	nextMonth: "Next month",
	clearAnswers: "Clear answers",
	clearForm: "Clear form",
	startingFresh: "Starting fresh",
	clearing: "Clearing",
	continue: "Continue",
	checkingCases: "Checking cases",
	search: "Search",
	results: "Results",
	sections: "Sections",
	section: "Section {position} of {count}",
	questionPosition: "Question {position}.",
	sectionPosition: "Section {position}.",
	requiredLabel: "Required.",
	// Web Apps' box under a Search field that allows a search for blank
	// (`cloudcare/partials/query/item.html`, HQ's `es` catalog for Spanish).
	searchForBlank: "Include results where '{label}' is blank",
	confirmMessage: "OK. Please continue.",
	expand: "Expand",
	collapse: "Collapse",
	untitledGroup: "Untitled group",
	repeatPosition: "Repeat {position}.",
	repeat: "Repeat",
	instances: "{count} instances",
	instancePosition: "Instance {position}",
	remove: "Remove",
	entry: "entry",
	addEntry: "Add {label}",
	pickDate: "Pick a date",
	dateLabel: "Date",
	timeLabel: "Time",
	mapUnavailable:
		"The map isn't available here. You can enter coordinates manually below.",
	manualCoordinates: "Enter coordinates manually",
	latitude: "Latitude",
	longitude: "Longitude",
	clearLocation: "Clear location",
	addressSearch: "Search for an address",
	addressSearchPlaceholder: "Search for an address or place",
	addressSearching: "Searching",
	addressSearchMinimum:
		"You can type at least {count} characters to see places",
	addressNoResults: "No matching places",
	addressLookupUnavailable:
		"Address search is unavailable. Try again in a moment.",
	addressChooseFromList: "Choose an address from the list",
	clearAddress: "Clear the address",
	locationGuidance:
		"You can search for an address or click the map to drop a pin",
	hereColumnsWaiting:
		"Columns that use your location stay blank until your browser shares it.",
	hereColumnsRefused:
		"Your browser isn't sharing your location, so columns that use it stay blank. You can allow location for this site in your browser's settings.",
	hereColumnsUnavailable:
		"Your browser couldn't find your location, so columns that use it stay blank. You can try again.",
	hereColumnsUnsupported:
		"This browser can't share your location, so columns that use it stay blank.",
	shareYourLocation: "Share your location",
	searchResultsRefusalTitle: "This form opens after a search",
	searchResultsRefusalBody:
		"This form reads what the search found. You can run the search, then choose the case again.",
	goToSearch: "Go to Search",
	searchResultsInvalidTitle: "The search before this form can't run",
	searchResultsMissingAnswer:
		"Search needs an answer for “{input}” to open this form.",
	searchResultsLoading: "Nova is loading what the search found for this form.",
	searchResultsLoadFailed:
		"What the search found didn't load. You can try again.",
	searchDeviceCasesLoadFailed:
		"Nova couldn't load the cases on this device that the search reads. Try again to run the search.",
	searchTableLoadFailed: "A data table didn't load",
	searchTableNeeded: "Nova needs this table to check your search answers.",
	searchResultsCap:
		"This search found {count} cases. CommCare's search sends a device the first 500, so this form reads 500 of them here too.",
	dataRefusalFormTitle: "This form stops here on a phone",
	dataRefusalLinksTitle: "This form's next step stops on a phone",
	dataRefusalMenuTitle: "This menu doesn't open on a phone",
	dataRefusalSearchTitle: "This search doesn't open on a phone",
	dataRefusalListTitle: "This case list doesn't open on a phone",
	dataRefusalFilterTitle: "Web Apps couldn’t filter these results",
	dataRefusalListWaitTitle: "A calculation stopped this case list",
	dataRefusalSearchReplayTitle: "A calculation stopped this search",
	dataRefusalActionReplayLimit:
		"Nova reached its limit for repeating a case list calculation. You can check for nested coalesce() calls in button conditions or the rule for excluding case owners. This limit applies only in Preview and App Tests.",
	dataRefusalSearchReplayLimit:
		"Nova reached its limit for repeating a Search calculation. You can simplify nested coalesce() calls in the Search fields. This limit applies only in Preview and App Tests.",
	dataRefusalListReplayLimit:
		"Nova reached its limit for repeating a case list calculation. You can simplify nested coalesce() calls or date and time calculations. This limit applies only in Preview and App Tests.",
	dataRefusalNegativeListWait:
		"A case list calculation has a negative wait time. You can check the first value in sleep() in the list filter or Default order.",
	dataRefusalNegativeSortWait:
		"A calculation in Default order has a negative wait time. You can change or clear the filter to see the list again.",
	dataRefusalAndroidFilterTitle: "Android couldn’t filter these results",
	dataRefusalSearchResultNul:
		"A Search calculation returned a null character. Preview and App Tests can’t use that character. You can check the data the formula reads.",
	dataRefusalAndroidResult:
		"Android couldn’t calculate a value in these Search results. You can check the column’s formula and the values it reads.",
	dataRefusalFilterCalculation:
		"Android couldn’t calculate a value used to sort these results. You can change or clear the filter to see the list again.",
	dataRefusalSubjectForm: "This form reads",
	dataRefusalSubjectLinks: "This form's links read",
	dataRefusalSubjectMenu: "This menu reads",
	dataRefusalSubjectSearch: "This search reads",
	dataRefusalSubjectList: "This case list reads",
	projectSearchTitle: "This search runs in CommCare HQ",
	projectSearchBody:
		"Open the published app in its connected project space to see the results.",
	dataRefusalPlacesPersona:
		"{subject} a place, and {worker} is assigned nowhere, so a phone stops here. You can give {worker} a place under Users and personas in App setup.",
	dataRefusalPlacesMe:
		"{subject} a place, and you're assigned nowhere, so a phone stops here. You can preview as a persona who has a place.",
	dataRefusalOwnerPlacePersona:
		"This form moves the case to {worker}'s place, and {worker} is assigned nowhere, so the case has no owner to move to and a phone stops here. You can give {worker} a place under Users and personas in App setup.",
	dataRefusalGroupCount:
		"This form needs one group to own its new cases. You can check the worker’s case-sharing groups in Project data and their places in App setup.",
	dataRefusalOwnerPlaceMe:
		"This form moves the case to your place, and you're assigned nowhere, so the case has no owner to move to and a phone stops here. You can preview as a persona who has a place.",
	dataRefusalTable:
		"{subject} “{table}”, which has no rows, so a phone stops here. You can add rows to “{table}” in Project data.",
	dataRefusalChoices:
		"“{question}” gets its choices from “{table}”, which has no rows, so a phone won't open it. You can add rows to “{table}” in Project data.",
	dataRefusalSearchChoices:
		"Search field “{input}” gets its choices from “{table}”, which has no rows, so a phone won't open this search. You can add rows to “{table}” in Project data.",
	dataRefusalSearchAnswers:
		"{subject} a search answer that was left blank, so a phone stops here. You can search again with that answer filled in.",
	dataRefusalSearchAnswersNotLoaded:
		"{subject} a Search answer. This screen didn’t receive the Search answers. You can check how it opens and where its rules get their answers.",
	dataRefusalSearchOpeningCheck:
		"Preview couldn’t run a check for “{input}” as Search opened. You can review the starting value and any patterns in the field or Search filter.",
	dataRefusalStartingRange:
		"Web Apps couldn’t open the starting dates for “{input}”. You can choose two dates or change its calculation in Search fields.",
	dataRefusalSpinner:
		"Android found several choices selected in “{input}”. This picker can show only one. You can check the saved values and the choices available to this worker.",
	dataRefusalAmbiguousSearchChoice:
		"One of the choice calculations in “{input}” read several values for a choice. You can choose a calculation that reads one label, saved value, or sort value per choice.",
	dataRefusalStartingChoice:
		"Search field “{input}” starts on a choice its list doesn't offer. CommCare could not finish updating the lists. You can check the starting answers and the filters that determine which choices appear.",
	dataRefusalWorkerPersona:
		"{subject} worker information {worker} doesn't have, so a phone stops here. If it reads {worker}'s place, you can give {worker} a place under Users and personas in App setup.",
	dataRefusalWorkerMe:
		"{subject} worker information you don't have, so a phone stops here. If it reads your place, you can preview as a persona who has a place.",
	dataRefusalCaseLocation:
		"A saved case location has coordinates a phone can’t read. A project editor can correct the location in the case data or choose another way to order the list.",
	dataRefusalDistanceCenter:
		"A distance test in this list’s filter reads its center again for each check, and one reading had coordinates a phone can’t read. A phone stops the list here too. You can check the calculation that gives the center.",
	uuidLengthTitle: "Preview stops at this identifier",
	uuidLengthBody:
		"{subject} uuid() with a length over {limit} characters. Preview builds these identifiers on Nova’s servers, once for every case, so it makes them up to {limit} characters. A phone makes the longer one. You can choose a shorter length in the calculation.",
	dataRefusalCaseOpenedDate:
		"CommCare couldn’t read a case’s Date opened. You can check that the form saves a calendar date, then sync to read the case again.",
	dataRefusalEntryRecord:
		"We couldn’t find the record for “{selection}” on this worker’s device. You can check where the form gets that record or choose a worker who has it.",
	dataRefusalOther:
		"{subject} a value a phone doesn't have at this point, so a phone stops here.",
	thisQuestion: "this question",
	thisSearchField: "this field",

	// ── Preview per platform ─────────────────────────────────────────
	// Android's home screen (`activities/HomeButtons.java`, strings `home.*`).
	deviceHomeStart: "Start",
	deviceHomeSaved: "Saved",
	deviceHomeIncomplete: "Incomplete",
	deviceHomeNoSaved: "No saved forms",
	deviceHomeNoIncomplete: "No incomplete forms",
	deviceHomeArchiveAccess: "Checking app access",
	deviceHomeRemoveDraft: "Remove",
	deviceHomeRemoveNamedDraft: "Remove {name}",
	deviceHomeDraftChanged:
		"This app changed since the form was saved. You can start another form from the app's home screen.",
	deviceHomeDraftLanguage:
		"This form was opened in another language. You can switch back to that language or start another form.",
	deviceHomeSync: "Sync with server",
	deviceHomeLastSync: "You last synced with the server: {time}",
	deviceHomeLogOut: "Log out of CommCare",
	// Android's case detail opened from a case list menu entry
	// (`select.detail.bypass`).
	detailDone: "Done",
	// Android's form screens (`form.entry.finish.button`, `repeat.dialog.*`).
	finish: "Finish",
	saveForLater: "Save for later",
	savingForm: "Saving form",
	saveIncompleteFailed:
		"Couldn't save this form. You can check the answers and try again.",
	repeatGoBack: "Go back",
	repeatAddNew: "Add a new {label}?",
	repeatAddAnother: "Add another {label}?",
	repeatDoNotAdd: "Do not add",
	repeatDoNotAddFinish: "Do not add, I'm finished",
	// Help, in each runtime's button and dialog.
	showHelp: "Show help",
	close: "Close",
	ok: "OK",
	// Android's location question (`R.string.get_location` and its siblings).
	recordLocation: "Record location",
	replaceLocation: "Replace location",
	findingLocation: "Finding location",
	locationAccuracy: "Location accuracy: {meters} m",
	cancelLocation: "Cancel",
	locationCaptureCancelled: "Location capture cancelled",
	latitudeLine: "Latitude: {dms}",
	longitudeLine: "Longitude: {dms}",
	altitudeLine: "Altitude: {m}m",
	accuracyLine: "Accuracy: {m}m",
	// Android's barcode question.
	scanBarcode: "Scan",
	// Android's capture widgets (`R.string.capture_image` and its siblings).
	switchCamera: "Switch camera",
	facePhotoGuide:
		"Center the face in the guide and keep still, or take the picture when you are ready.",
	photoFrameGuide:
		"Line up the subject inside the rectangle. The photo includes the whole frame.",
	cameraUnavailable:
		"The camera could not open. Check camera access and try again.",
	takePicture: "Take picture",
	chooseImage: "Choose image",
	removeImage: "Remove image",
	chooseAudio: "Choose audio",
	pauseRecording: "Pause recording",
	resumeRecording: "Resume recording",
	recordSound: "Record sound",
	startRecording: "Start recording",
	stopRecording: "Stop recording",
	recordVideo: "Record video",
	chooseVideo: "Choose video",
	// Android's completion of a form opened for a case the phone lacks: Core
	// refuses to process it (`CaseXmlParser.java::loadCase`), so the phone
	// quarantines it and posts "Form Record Quarantined"
	// (`notification.quarantine.local.*`).
	formNotProcessedTitle: "CommCare couldn't save this form",
	formNotProcessedDetail:
		"The phone doesn't have the case this form changes, so the phone couldn't save the form. A worker sees “Form Record Quarantined”.",
} as const;

export type RuntimeMessage = keyof typeof english;
const spanish: Record<RuntimeMessage, string> = {
	// These strings become submitted answers. HQ's pinned translation catalog has
	// no Spanish overrides for the Android device's four built-in messages.
	androidAppRegistrationSaved: english.androidAppRegistrationSaved,
	androidAppRegistrationFailed: english.androidAppRegistrationFailed,
	androidAppRegistrationPartial: english.androidAppRegistrationPartial,
	androidAppFingersScanned: english.androidAppFingersScanned,
	home: "Inicio",
	breadcrumbPath: "Mostrar la ruta de navegación",
	pageNavigation: "Navegación de páginas",
	formGettingReady: "El formulario se está preparando.",
	formActivityOpened: "{worker} abrió hace poco este formulario para {record}.",
	formActivitySubmitted:
		"{worker} envió hace poco este formulario para {record}.",
	formActivitySameRecord: "el mismo registro",
	formActivityStale:
		"Es posible que tus datos hayan cambiado desde la última sincronización.",
	searchGettingReady: "La búsqueda se está preparando.",
	retrySearchStartingDates: "Volver a cargar las fechas iniciales",
	answersLocked: "Las respuestas están bloqueadas mientras termina el envío.",
	freshFormStarting: "Se está abriendo una nueva entrada del formulario.",
	caseDataRefreshing:
		"Los datos se están actualizando. Sus respuestas siguen aquí.",
	selectedRecordLoading:
		"El registro seleccionado se está cargando. Las respuestas estarán disponibles en breve.",
	formPreparing:
		"El formulario se está preparando. Sus respuestas siguen aquí.",
	repeatUpdating:
		"Las respuestas están en pausa mientras se actualiza esta repetición.",

	cases: "Registros",
	case: "Registro",
	thisCase: "este registro",
	formCountOne: "{count} formulario",
	formCountMany: "{count} formularios",
	caseCountOne: "{count} registro",
	caseCountMany: "{count} registros",
	groupCountOne: "{count} grupo",
	groupCountMany: "{count} grupos",
	selectedCountOne: "{count} registro seleccionado",
	selectedCountMany: "{count} registros seleccionados",
	filterResults: "Filtrar resultados",
	filterPage: "Filtrar esta página",
	clearFilter: "Borrar el filtro",
	filteredCount: "{shown} de {total}",
	onThisPage: "{count} en esta página",
	countShown: "{count} en pantalla",
	casesInGroups: "{cases} en {groups}",
	resultRange: "{start}–{end} de {total}",
	showingResults: "Mostrando {count}",
	resultsFound: "Resultados: {count}",
	showCaseMap: "Mostrar mapa",
	hideCaseMap: "Ocultar mapa",
	caseMap: "Ubicaciones de los registros",
	caseMapUnavailable:
		"No se pudo abrir el mapa. Puede elegir un registro de la lista.",
	invalidMapInformation: "No se pudieron mostrar algunos datos del mapa.",
	showCaseAddress: "Mostrar dirección",
	pageFilterScope:
		"Este filtro busca en esta página ({count}). Puede ir a otra página para buscar más registros.",
	expandCaseDetails: "Mostrar detalles del caso",
	collapseCaseDetails: "Ocultar detalles del caso",
	viewCaseDetails: "Ver detalles de {name}",
	continueWithCase: "Continuar con {name}",
	chooseCase: "Seleccionar {name}",
	removeCase: "Quitar {name}",
	chooseCaseDetails: "Puede seleccionar un registro para ver sus detalles",
	chooseCaseContinue: "Puede seleccionar un registro para continuar",
	chooseCaseTask: "¿Qué desea hacer con este registro?",
	chooseCasesForm: "Puede elegir el formulario para estos registros",
	chooseCases: "Puede elegir los registros para este formulario",
	automaticSelectionTooMany:
		"Coinciden {count} registros. La lista admite hasta {maximum}.",
	automaticSelectionFailed:
		"No se pudo continuar automáticamente con estos registros.",
	automaticSelectionUnavailable:
		"Puede volver o limitar la búsqueda e intentarlo de nuevo.",
	chooseAllShown: "Seleccionar todos los registros mostrados",
	reviewSelectedCases: "Revisar los registros seleccionados",
	selectedCases: "Registros seleccionados",
	selectionOrder: "El formulario usará estos registros en este orden",
	upToCases: "Hasta {count}",
	selectionLimitOne: "Puede seleccionar hasta {count} registro",
	selectionLimitMany: "Puede seleccionar hasta {count} registros",
	caseSelected: "{name} seleccionado. Total: {count}.",
	caseRemoved: "{name} eliminado de la selección. Total: {count}.",
	selectionSkipped:
		"Seleccionados: {count}. Sin seleccionar: {skipped}, porque el límite es {maximum}.",
	selectionUnavailable:
		"No se pudieron confirmar los registros seleccionados. Puede revisar o borrar la selección.",
	clearCaseSelection: "Borrar selección",
	selectionChanged:
		"Registros que ya no están disponibles: {count}. Puede revisar la selección antes de continuar.",
	selectionCheckFailed:
		"No se pudieron comprobar los registros seleccionados. Puede intentarlo de nuevo.",
	chooseAtLeastOne: "Puede seleccionar al menos un registro para continuar",
	chooseFewerOne:
		"Puede quitar {count} registro de la selección para continuar",
	chooseFewerMany:
		"Puede quitar {count} registros de la selección para continuar",
	groupSelection:
		"Al seleccionar un grupo, se elige su primer registro. Las filas siguientes son solo de consulta.",
	noValue: "Sin valor",
	callPhone: "Llamar al {number}",
	clearSearch: "Borrar búsqueda",
	searchAgain: "Buscar de nuevo",
	sortBy: "Ordenar por",
	sortedUp: "en orden ascendente",
	sortedDown: "en orden descendente",
	sortPriority: "orden {priority}",
	previous: "Anterior",
	resultsPages: "Páginas de resultados",
	loadingCases: "Cargando registros…",
	loadingCase: "Cargando este registro",
	updatingCases: "Actualizando registros…",
	caseUnavailable: "Este registro ya no está disponible",
	chooseAnotherCase: "Puede volver a los resultados para elegir otro registro",
	caseLoadFailed: "No se pudo cargar este registro",
	retryCase: "Puede intentarlo de nuevo para ver este registro",
	tryAgain: "Intentar de nuevo",
	signIn: "Iniciar sesión",
	signedOut: "La sesión ha terminado",
	signInCase: "Puede iniciar sesión de nuevo para ver este registro",
	signInCases: "Puede iniciar sesión de nuevo para ver estos registros",
	noPageFilterMatches: "Ningún registro de esta página coincide con el filtro",
	noFilterMatches: "Ningún registro coincide con el filtro",
	retryPageFilter:
		"Puede borrar el filtro, probar otra frase o consultar otra página",
	retryFilter: "Puede borrar el filtro o probar otra frase",
	noCasesToShow: "No hay registros para mostrar",
	filterAfterUnavailableCase:
		"Web Apps abre una lista vacía cuando el registro anterior no está disponible. Puede escribir un filtro o pulsar Intro en el campo vacío para ver todos los registros disponibles.",
	retryResults:
		"Puede buscar de nuevo o cambiar los registros que aparecen en los resultados",
	noRelatedCases: "Aún no hay registros relacionados",
	chooseOtherParent:
		"Puede elegir otro registro principal que tenga registros relacionados",
	createRelatedCase:
		"Puede elegir otro registro principal o crear un registro relacionado con este",
	noCasesYet: "Aún no hay registros",
	createCase:
		"Puede crear un registro o añadir registros de ejemplo en los datos de registros",
	askCreateCase:
		"Puede pedir a un editor de la aplicación que cree un registro o añada registros de ejemplo",
	noChoicesMatch: "Ninguna opción coincide con su búsqueda",
	noSearchMatches: "Ningún registro coincide con la búsqueda",
	retrySearch:
		"Puede revisar la ortografía, borrar un campo o ampliar la búsqueda",
	retrySearchOrRegister:
		"Puede revisar la ortografía, ampliar la búsqueda o crear un nuevo registro",
	noTaskCases: "No hay registros disponibles para esta tarea",
	taskCasesUnavailable:
		"Los registros existentes no cumplen las condiciones de esta tarea. Pueden estar disponibles a medida que avance el trabajo.",
	casesLoadFailed: "No se pudo cargar la lista de registros",
	retryCases: "Puede intentarlo de nuevo para ver los registros",
	countLoadFailed: "No pude comprobar por qué no se muestran registros",
	retryCount:
		"Puede intentarlo de nuevo para comprobar si faltan registros o si las condiciones de disponibilidad los ocultan",
	noSearchCases: "No hay registros disponibles para esta búsqueda",
	reviewSearchAvailability:
		"Puede cambiar la búsqueda o revisar los registros disponibles en los resultados",
	askReviewSearchAvailability:
		"Puede cambiar la búsqueda o pedir a un editor de la aplicación que revise los registros disponibles",
	changeSearch: "Puede cambiar la búsqueda para ver resultados",
	changeSearchInformation:
		"Puede cambiar los datos de la búsqueda para actualizar los resultados",
	searchNeedsAttention: "La búsqueda necesita atención",
	searchReviewHiddenField: "Puede revisar este campo oculto en el editor.",
	searchReviewGroup: "Puede revisar este campo en",
	retrySearchInformation:
		"Puede cambiar los datos de la búsqueda y buscar de nuevo",
	caseSignedOut:
		"La sesión ha terminado. Puede iniciar sesión para ver la información de este registro.",
	caseInformationFailed: "No se pudo cargar la información de este registro.",

	required: "Este campo es obligatorio",
	reviewHighlightedQuestion: "Revise la pregunta resaltada.",
	searchRequired: "Complete esta respuesta antes de buscar.",
	invalid: "Valor no válido",
	wholeNumber: "Esta pregunta necesita un número entero.",
	number: "Esta pregunta necesita un número.",
	integerRange: "El número debe estar entre -2,147,483,648 y 2,147,483,647.",
	numberTooLarge: "El número es demasiado grande para guardarlo.",
	numberKeypadAnswer:
		"Esta respuesta admite dígitos, con un + o un - opcional al principio y una parte decimal opcional.",
	date: "«{value}» no es una fecha. Elija una en el calendario.",
	time: "«{value}» no es una hora. Introduzca una hora como 14:30.",
	missingTime: "Introduzca una hora: esta pregunta necesita ambas.",
	missingDate: "Elija una fecha: esta pregunta necesita ambas.",
	dateTime: "«{value}» no es una fecha y hora.",
	refusalPreloadTitle: "Este formulario no se puede abrir para {caseName}",
	refusalPreloadBody:
		"El valor de {property} de {caseName} es «{value}», que no es {type}, así que CommCare no abrirá este formulario para ese registro. Puede elegir otro registro.",
	refusalStartingValueTitle: "Este formulario aún no se puede abrir",
	refusalStartingValueBody:
		"El valor inicial de «{question}» da «{value}», que no es {type}, así que CommCare no abrirá el formulario. Puede cambiar el valor inicial de la pregunta para que dé {type}.",
	refusalRepeatInsert:
		"No se puede añadir otra entrada de «{repeat}»: el valor inicial de «{question}» da «{value}», que no es {type}. Puede cambiar el valor inicial de la pregunta para que dé {type}.",
	chooseAnotherRecord: "Elegir otro registro",
	backToList: "Volver a la lista",
	answerTypeDate: "una fecha",
	answerTypeTime: "una hora",
	answerTypeDatetime: "una fecha y hora",
	answerTypeInt: "un número entero",
	answerTypeLong:
		"un número entero entre −9 223 372 036 854 775 808 y 9 223 372 036 854 775 807",
	answerTypeBoolean: "una respuesta de sí o no",
	refusalDateAsBoolean:
		"El cálculo de «{question}» da una fecha. Puede comparar la fecha con otro valor para obtener una respuesta de sí o no, o elegir un tipo de respuesta de fecha.",
	refusalEmptyCalculatedChoice:
		"El cálculo de «{question}» da una lista con una opción vacía. Puede modificar el cálculo para que empiece con la primera opción.",
	refusalBooleanStartingAnswer:
		"«{question}» contiene una respuesta de sí o no. CommCare puede establecer esa respuesta mediante un cálculo. Puede pasar el valor inicial a Cálculo o elegir otro tipo de respuesta.",
	answerTypeDecimal: "un número",
	answerTypeGeopoint: "una ubicación",
	answerTypeChoiceList: "una lista de opciones sin una selección vacía",
	back: "Atrás",
	goBack: "Volver",
	backToResults: "Volver a los resultados",
	next: "Siguiente",
	submit: "Enviar",
	submitting: "Enviando",
	clear: "Borrar",
	cancel: "Cancelar",
	previousMonth: "Mes anterior",
	nextMonth: "Mes siguiente",
	clearAnswers: "Borrar respuestas",
	clearForm: "Borrar formulario",
	startingFresh: "Empezando de nuevo",
	clearing: "Borrando",
	continue: "Continuar",
	checkingCases: "Comprobando registros",
	search: "Buscar",
	results: "Resultados",
	sections: "Secciones",
	section: "Sección {position} de {count}",
	questionPosition: "Pregunta {position}.",
	sectionPosition: "Sección {position}.",
	requiredLabel: "Obligatoria.",
	searchForBlank: "Incluir resultados donde '{label}' está en blanco",
	confirmMessage: "OK. Por favor continue.",
	expand: "Expandir",
	collapse: "Contraer",
	untitledGroup: "Grupo sin título",
	repeatPosition: "Repetición {position}.",
	repeat: "Repetición",
	instances: "{count} repeticiones",
	instancePosition: "Repetición {position}",
	remove: "Quitar",
	entry: "entrada",
	addEntry: "Añadir {label}",
	pickDate: "Elegir una fecha",
	dateLabel: "Fecha",
	timeLabel: "Hora",
	mapUnavailable:
		"El mapa no está disponible aquí. Puede introducir las coordenadas manualmente abajo.",
	manualCoordinates: "Introducir coordenadas manualmente",
	latitude: "Latitud",
	longitude: "Longitud",
	clearLocation: "Borrar ubicación",
	addressSearch: "Buscar una dirección",
	addressSearchPlaceholder: "Buscar una dirección o un lugar",
	addressSearching: "Buscando",
	addressSearchMinimum: "Puedes buscar con al menos {count} caracteres",
	addressNoResults: "No hay lugares que coincidan",
	addressLookupUnavailable:
		"La búsqueda de direcciones no está disponible. Vuelve a intentarlo en un momento.",
	addressChooseFromList: "Elige una dirección de la lista",
	clearAddress: "Borrar la dirección",
	locationGuidance:
		"Puedes buscar una dirección o tocar el mapa para marcar un punto",
	hereColumnsWaiting:
		"Las columnas que usan tu ubicación quedan en blanco hasta que el navegador la comparta.",
	hereColumnsRefused:
		"El navegador no está compartiendo tu ubicación, así que las columnas que la usan quedan en blanco. Puedes permitir la ubicación para este sitio en la configuración del navegador.",
	hereColumnsUnavailable:
		"El navegador no pudo encontrar tu ubicación, así que las columnas que la usan quedan en blanco. Puedes intentarlo de nuevo.",
	hereColumnsUnsupported:
		"Este navegador no puede compartir tu ubicación, así que las columnas que la usan quedan en blanco.",
	shareYourLocation: "Compartir tu ubicación",
	searchResultsRefusalTitle: "Este formulario se abre después de una búsqueda",
	searchResultsRefusalBody:
		"Este formulario lee lo que encontró la búsqueda. Puedes hacer la búsqueda y luego elegir el registro de nuevo.",
	goToSearch: "Ir a la búsqueda",
	searchResultsInvalidTitle:
		"La búsqueda anterior a este formulario no se puede hacer",
	searchResultsMissingAnswer:
		"La búsqueda necesita una respuesta en «{input}» para abrir este formulario.",
	searchResultsLoading:
		"Nova está cargando lo que encontró la búsqueda para este formulario.",
	searchResultsLoadFailed:
		"Lo que encontró la búsqueda no se cargó. Puedes intentarlo de nuevo.",
	searchDeviceCasesLoadFailed:
		"Nova no pudo cargar los registros de este dispositivo que lee la búsqueda. Inténtalo de nuevo para hacer la búsqueda.",
	searchTableLoadFailed: "No se pudo cargar una tabla de datos",
	searchTableNeeded:
		"Nova necesita esta tabla para comprobar tus respuestas de búsqueda.",
	searchResultsCap:
		"Esta búsqueda encontró {count} registros. La búsqueda de CommCare envía al dispositivo los primeros 500, así que este formulario también lee 500 de ellos aquí.",
	dataRefusalFormTitle: "Este formulario se detiene aquí en un teléfono",
	dataRefusalLinksTitle:
		"El siguiente paso de este formulario se detiene en un teléfono",
	dataRefusalMenuTitle: "Este menú no se abre en un teléfono",
	dataRefusalSearchTitle: "Esta búsqueda no se abre en un teléfono",
	dataRefusalListTitle: "Esta lista de casos no se abre en un teléfono",
	dataRefusalFilterTitle: "Web Apps no pudo filtrar estos resultados",
	dataRefusalListWaitTitle: "Un cálculo detuvo esta lista de casos",
	dataRefusalSearchReplayTitle: "Un cálculo detuvo esta búsqueda",
	dataRefusalActionReplayLimit:
		"Nova alcanzó el límite de repeticiones de un cálculo de la lista de casos. Puede revisar las llamadas anidadas a coalesce() en las condiciones de los botones o en la regla para excluir propietarios de casos. Este límite solo se aplica en la vista previa y las pruebas de la aplicación.",
	dataRefusalSearchReplayLimit:
		"Nova alcanzó el límite de repeticiones de un cálculo de búsqueda. Puede simplificar las llamadas anidadas a coalesce() en los campos de búsqueda. Este límite solo se aplica en la vista previa y las pruebas de la aplicación.",
	dataRefusalListReplayLimit:
		"Nova alcanzó el límite de repeticiones de un cálculo de la lista de casos. Puede simplificar las llamadas anidadas a coalesce() o los cálculos de fecha y hora. Este límite solo se aplica en la vista previa y las pruebas de la aplicación.",
	dataRefusalNegativeListWait:
		"Un cálculo de la lista de casos tiene un tiempo de espera negativo. Puede revisar el primer valor de sleep() en el filtro de la lista o en el orden predeterminado.",
	dataRefusalNegativeSortWait:
		"Un cálculo del orden predeterminado tiene un tiempo de espera negativo. Puede cambiar o borrar el filtro para volver a ver la lista.",
	dataRefusalAndroidFilterTitle: "Android no pudo filtrar estos resultados",
	dataRefusalSearchResultNul:
		"Un cálculo de búsqueda devolvió un carácter nulo. La vista previa y las pruebas de la aplicación no pueden usar ese carácter. Puede revisar los datos que lee la fórmula.",
	dataRefusalAndroidResult:
		"Android no pudo calcular un valor en estos resultados de búsqueda. Puede revisar la fórmula de la columna y los valores que usa.",
	dataRefusalFilterCalculation:
		"Android no pudo calcular un valor para ordenar estos resultados. Puede cambiar o borrar el filtro para volver a ver la lista.",
	dataRefusalSubjectForm: "Este formulario lee",
	dataRefusalSubjectLinks: "Los enlaces de este formulario leen",
	dataRefusalSubjectMenu: "Este menú lee",
	dataRefusalSubjectSearch: "Esta búsqueda lee",
	dataRefusalSubjectList: "Esta lista de casos lee",
	projectSearchTitle: "Esta búsqueda se realiza en CommCare HQ",
	projectSearchBody:
		"Abra la aplicación publicada en el espacio de proyecto conectado para ver los resultados.",
	dataRefusalPlacesPersona:
		"{subject} un lugar, y {worker} no tiene ningún lugar asignado, así que un teléfono se detiene aquí. Puede darle un lugar a {worker} en Usuarios y personas, en la configuración de la app.",
	dataRefusalPlacesMe:
		"{subject} un lugar, y usted no tiene ningún lugar asignado, así que un teléfono se detiene aquí. Puede ver la vista previa como una persona que tenga un lugar.",
	dataRefusalOwnerPlacePersona:
		"Este formulario mueve el caso al lugar de {worker}, y {worker} no tiene ningún lugar asignado, así que el caso no tiene a qué propietario moverse y un teléfono se detiene aquí. Puede darle un lugar a {worker} en Usuarios y personas, en la configuración de la app.",
	dataRefusalGroupCount:
		"Este formulario necesita un solo grupo para sus nuevos casos. Puede revisar los grupos de esta persona en Datos del proyecto y sus lugares en la configuración de la aplicación.",
	dataRefusalOwnerPlaceMe:
		"Este formulario mueve el caso a su lugar, y usted no tiene ningún lugar asignado, así que el caso no tiene a qué propietario moverse y un teléfono se detiene aquí. Puede ver la vista previa como una persona que tenga un lugar.",
	dataRefusalTable:
		"{subject} «{table}», que no tiene filas, así que un teléfono se detiene aquí. Puede añadir filas a «{table}» en los datos del proyecto.",
	dataRefusalChoices:
		"«{question}» toma sus opciones de «{table}», que no tiene filas, así que un teléfono no la abrirá. Puede añadir filas a «{table}» en los datos del proyecto.",
	dataRefusalSearchChoices:
		"El campo de búsqueda «{input}» toma sus opciones de «{table}», que no tiene filas, así que un teléfono no abrirá esta búsqueda. Puede añadir filas a «{table}» en los datos del proyecto.",
	dataRefusalSearchAnswers:
		"{subject} una respuesta de búsqueda que quedó en blanco, así que un teléfono se detiene aquí. Puede buscar de nuevo con esa respuesta.",
	dataRefusalSearchAnswersNotLoaded:
		"{subject} una respuesta de búsqueda. Esta pantalla no recibió las respuestas de la búsqueda. Puede revisar cómo se abre y de dónde obtienen las respuestas sus reglas.",
	dataRefusalSearchOpeningCheck:
		"La vista previa no pudo ejecutar una comprobación de «{input}» al abrir la búsqueda. Puede revisar el valor inicial y los patrones del campo o del filtro de búsqueda.",
	dataRefusalStartingRange:
		"Web Apps no pudo abrir las fechas iniciales de «{input}». Puede elegir dos fechas o cambiar el cálculo en los campos de búsqueda.",
	dataRefusalSpinner:
		"Android encontró varias opciones seleccionadas en «{input}». Este campo solo permite una. Puede revisar los valores guardados y las opciones disponibles para esta persona.",
	dataRefusalAmbiguousSearchChoice:
		"Un cálculo de opciones en «{input}» leyó varios valores para una opción. Puede usar un cálculo que lea una sola etiqueta, un solo valor guardado o un solo valor de orden por opción.",
	dataRefusalStartingChoice:
		"El campo de búsqueda «{input}» empieza con una opción que su lista no ofrece. CommCare no pudo terminar de actualizar las listas. Puede revisar las respuestas iniciales y los filtros que deciden qué opciones aparecen.",
	dataRefusalWorkerPersona:
		"{subject} información del trabajador que {worker} no tiene, así que un teléfono se detiene aquí. Si lee el lugar de {worker}, puede darle un lugar a {worker} en Usuarios y personas, en la configuración de la app.",
	dataRefusalWorkerMe:
		"{subject} información del trabajador que usted no tiene, así que un teléfono se detiene aquí. Si lee su lugar, puede ver la vista previa como una persona que tenga un lugar.",
	dataRefusalCaseLocation:
		"Una ubicación guardada tiene coordenadas que el teléfono no puede leer. Una persona con permiso para editar el proyecto puede corregir la ubicación en los datos del caso o elegir otro orden para la lista.",
	dataRefusalDistanceCenter:
		"Una prueba de distancia en el filtro de esta lista lee su centro de nuevo en cada comprobación, y una lectura tenía coordenadas que el teléfono no puede leer. Un teléfono también detiene la lista aquí. Puede revisar el cálculo que da el centro.",
	uuidLengthTitle: "La vista previa se detiene en este identificador",
	uuidLengthBody:
		"{subject} uuid() con una longitud de más de {limit} caracteres. La vista previa crea estos identificadores en los servidores de Nova, uno por cada caso, así que los crea de hasta {limit} caracteres. Un teléfono crea el más largo. Puede elegir una longitud menor en el cálculo.",
	dataRefusalCaseOpenedDate:
		"CommCare no pudo leer la fecha de apertura de un caso. Puede comprobar que el formulario guarde una fecha de calendario y luego sincronizar para volver a leer el caso.",
	dataRefusalEntryRecord:
		"No encontramos el registro para «{selection}» en el dispositivo de este trabajador. Puede revisar de dónde obtiene ese registro el formulario o elegir a un trabajador que lo tenga.",
	dataRefusalOther:
		"{subject} un valor que un teléfono no tiene en este punto, así que un teléfono se detiene aquí.",
	thisQuestion: "esta pregunta",
	thisSearchField: "este campo",

	deviceHomeStart: "Iniciar",
	deviceHomeSaved: "Guardados",
	deviceHomeIncomplete: "Incompletos",
	deviceHomeNoSaved: "No hay formularios guardados",
	deviceHomeNoIncomplete: "No hay formularios incompletos",
	deviceHomeArchiveAccess: "Comprobando el acceso a la aplicación",
	deviceHomeRemoveDraft: "Quitar",
	deviceHomeRemoveNamedDraft: "Quitar {name}",
	deviceHomeDraftChanged:
		"La aplicación cambió desde que se guardó el formulario. Puede iniciar otro desde la pantalla de inicio de la aplicación.",
	deviceHomeDraftLanguage:
		"Este formulario se abrió en otro idioma. Puede volver a ese idioma o iniciar otro formulario.",
	deviceHomeSync: "Sincronizar con el servidor",
	deviceHomeLastSync: "Última sincronización con el servidor: {time}",
	deviceHomeLogOut: "Cerrar sesión en CommCare",
	detailDone: "Listo",
	finish: "Terminar",
	saveForLater: "Guardar para más tarde",
	savingForm: "Guardando formulario",
	saveIncompleteFailed:
		"No se pudo guardar el formulario. Puede revisar las respuestas y volver a intentarlo.",
	repeatGoBack: "Volver",
	repeatAddNew: "¿Agregar un nuevo {label}?",
	repeatAddAnother: "¿Agregar otro {label}?",
	repeatDoNotAdd: "No agregar",
	repeatDoNotAddFinish: "No agregar, terminé",
	showHelp: "Mostrar ayuda",
	close: "Cerrar",
	ok: "Aceptar",
	recordLocation: "Registrar ubicación",
	replaceLocation: "Reemplazar ubicación",
	findingLocation: "Buscando ubicación",
	locationAccuracy: "Precisión de la ubicación: {meters} m",
	cancelLocation: "Cancelar",
	locationCaptureCancelled: "Captura de ubicación cancelada",
	latitudeLine: "Latitud: {dms}",
	longitudeLine: "Longitud: {dms}",
	altitudeLine: "Altitud: {m}m",
	accuracyLine: "Precisión: {m}m",
	scanBarcode: "Escanear",
	switchCamera: "Cambiar de cámara",
	facePhotoGuide:
		"Centra el rostro en la guía y quédate quieto, o toma la foto cuando estés listo.",
	photoFrameGuide:
		"Coloque el motivo dentro del rectángulo. La foto incluye todo el encuadre.",
	cameraUnavailable:
		"No se pudo abrir la cámara. Compruebe el acceso y vuelva a intentarlo.",
	takePicture: "Tomar foto",
	chooseImage: "Elegir imagen",
	removeImage: "Quitar imagen",
	chooseAudio: "Elegir audio",
	pauseRecording: "Pausar grabación",
	resumeRecording: "Continuar grabación",
	recordSound: "Grabar sonido",
	startRecording: "Empezar a grabar",
	stopRecording: "Detener la grabación",
	recordVideo: "Grabar video",
	chooseVideo: "Elegir video",
	formNotProcessedTitle: "CommCare no pudo guardar este formulario",
	formNotProcessedDetail:
		"El teléfono no tiene el caso que cambia este formulario, así que no pudo guardarlo. Quien trabaja ve “Form Record Quarantined”.",
};

export function runtimeLanguage(language: LanguageTag | null | undefined) {
	const base = language?.split("-")[0] ?? "eng";
	const catalogLanguage = base === "spa" ? "spa" : "eng";
	return { catalogLanguage, fallback: base !== catalogLanguage } as const;
}

/** Intl accepts the canonical language tag, including its regional suffix.
 * Calendar text uses the same bounded catalog as the other worker controls. */
export function runtimeDateLocale(language: LanguageTag | null | undefined) {
	return runtimeLanguage(language).fallback ? "eng" : (language ?? "eng");
}

export function runtimeMessage(
	language: LanguageTag | null | undefined,
	key: RuntimeMessage,
	values: Readonly<Record<string, string | number>> = {},
): string {
	let text: string =
		runtimeLanguage(language).catalogLanguage === "spa"
			? spanish[key]
			: english[key];
	for (const [name, value] of Object.entries(values))
		text = text.replaceAll(`{${name}}`, String(value));
	return text;
}

/** A refused value as refusal copy quotes it: 60 characters at most, a
 * longer one shortened with "…" inside the quotes. */
export function refusalValueText(value: string): string {
	const characters = [...value];
	return characters.length > 60
		? `${characters.slice(0, 59).join("")}…`
		: value;
}

const ANSWER_TYPE_PHRASE: Readonly<Record<RefusingAnswerType, RuntimeMessage>> =
	{
		date: "answerTypeDate",
		time: "answerTypeTime",
		datetime: "answerTypeDatetime",
		int: "answerTypeInt",
		long: "answerTypeLong",
		boolean: "answerTypeBoolean",
		decimal: "answerTypeDecimal",
		geopoint: "answerTypeGeopoint",
		"choice-list": "answerTypeChoiceList",
	};

/** The names a refusal's copy reads, resolved by the surface showing it. */
export interface RefusalCopyNames {
	/** A preload's case: its `case_name`. */
	readonly caseName?: string;
	/** A preload's property label. */
	readonly property?: string;
	/** The question's label. */
	readonly question?: string;
	/** A repeat insert's repeat label. */
	readonly repeat?: string;
}

/** The copy for a refused setvalue: a heading for the two causes that stop
 * the form, and the body every surface shows. */
export function refusalCopy(
	language: LanguageTag | null | undefined,
	details: SetvalueRefusalDetails,
	names: RefusalCopyNames,
): { readonly title?: string; readonly body: string } {
	const values = {
		value: refusalValueText(details.value),
		type: runtimeMessage(language, ANSWER_TYPE_PHRASE[details.answerType]),
		caseName: names.caseName ?? runtimeMessage(language, "case"),
		property: names.property ?? details.property ?? "",
		question: names.question ?? details.path,
		repeat: names.repeat ?? runtimeMessage(language, "entry"),
	};
	if (details.answerType === "boolean") {
		return {
			...(details.cause === "repeat-insert"
				? {}
				: {
						title: runtimeMessage(
							language,
							"refusalStartingValueTitle",
							values,
						),
					}),
			body: runtimeMessage(language, "refusalBooleanStartingAnswer", values),
		};
	}
	switch (details.cause) {
		case "preload":
			return {
				title: runtimeMessage(language, "refusalPreloadTitle", values),
				body: runtimeMessage(language, "refusalPreloadBody", values),
			};
		case "starting-value":
			return {
				title: runtimeMessage(language, "refusalStartingValueTitle", values),
				body: runtimeMessage(language, "refusalStartingValueBody", values),
			};
		case "repeat-insert":
			return { body: runtimeMessage(language, "refusalRepeatInsert", values) };
	}
}

/** Where a data refusal stops the running app. */
export type DataRefusalSurface =
	| PreviewDataRefusalStage
	| "menu"
	| "search"
	| "list"
	| "filter";

/** The names a data refusal's copy reads, resolved by the surface showing it. */
export interface DataRefusalCopyNames {
	/** The persona previewing; absent when previewing as oneself. */
	readonly worker?: string;
	/** The question whose choices come from the table. */
	readonly question?: string;
	/** The Search prompt whose choices come from the table. */
	readonly input?: string;
}

const DATA_REFUSAL_TITLE: Readonly<Record<DataRefusalSurface, RuntimeMessage>> =
	{
		form: "dataRefusalFormTitle",
		links: "dataRefusalLinksTitle",
		menu: "dataRefusalMenuTitle",
		search: "dataRefusalSearchTitle",
		list: "dataRefusalListTitle",
		filter: "dataRefusalFilterTitle",
	};

const DATA_REFUSAL_SUBJECT: Readonly<
	Record<DataRefusalSurface, RuntimeMessage>
> = {
	form: "dataRefusalSubjectForm",
	links: "dataRefusalSubjectLinks",
	menu: "dataRefusalSubjectMenu",
	search: "dataRefusalSubjectSearch",
	list: "dataRefusalSubjectList",
	filter: "dataRefusalSubjectList",
};

/**
 * The copy for data a device holds none of: what a phone does there and
 * what to change. Never a fault's wording: the app is right, the data is
 * empty.
 */
export function dataRefusalCopy(
	language: LanguageTag | null | undefined,
	surface: DataRefusalSurface,
	subject: PreviewDataRefusalSubject,
	names: DataRefusalCopyNames = {},
): { readonly title: string; readonly body: string } {
	const title = runtimeMessage(language, DATA_REFUSAL_TITLE[surface]);
	const lead = runtimeMessage(language, DATA_REFUSAL_SUBJECT[surface]);
	const body = (key: RuntimeMessage, values: Record<string, string> = {}) =>
		runtimeMessage(language, key, { subject: lead, ...values });
	switch (subject.kind) {
		case "entry-record":
			return {
				title,
				body: body("dataRefusalEntryRecord", { selection: subject.selection }),
			};
		case "hidden-calculation":
			return {
				title,
				body: body(
					subject.problem === "date-as-boolean"
						? "refusalDateAsBoolean"
						: "refusalEmptyCalculatedChoice",
					{ question: subject.question },
				),
			};
		case "project-search":
			return {
				title: body("projectSearchTitle"),
				body: body("projectSearchBody"),
			};
		case "places":
			return {
				title,
				body:
					names.worker === undefined
						? body("dataRefusalPlacesMe")
						: body("dataRefusalPlacesPersona", { worker: names.worker }),
			};
		case "group-count":
			return { title, body: body("dataRefusalGroupCount") };
		case "invalid-case-location":
			return { title, body: body("dataRefusalCaseLocation") };
		case "invalid-distance-center":
			return { title, body: body("dataRefusalDistanceCenter") };
		case "search-replay-limit":
			// Registration, Search visibility and the owner rule all use
			// the same evaluator, even on a list without a Search screen.
			if (surface === "list" || surface === "filter")
				return {
					title: body("dataRefusalListWaitTitle"),
					body: body("dataRefusalActionReplayLimit"),
				};
			return {
				title: body("dataRefusalSearchReplayTitle"),
				body: body("dataRefusalSearchReplayLimit"),
			};
		case "list-replay-limit":
			return {
				title: body("dataRefusalListWaitTitle"),
				body: body("dataRefusalListReplayLimit"),
			};
		case "negative-list-wait":
			return {
				title: body("dataRefusalListWaitTitle"),
				body: body("dataRefusalNegativeListWait"),
			};
		case "negative-sort-wait":
			return { title, body: body("dataRefusalNegativeSortWait") };
		case "uuid-length-over-limit":
			return {
				title: runtimeMessage(language, "uuidLengthTitle"),
				body: body("uuidLengthBody", {
					limit: PREVIEW_UUID_LENGTH_LIMIT.toLocaleString(
						runtimeDateLocale(language),
					),
				}),
			};
		case "invalid-case-opened-date":
			return { title, body: body("dataRefusalCaseOpenedDate") };
		case "owner-place":
			return {
				title,
				body:
					names.worker === undefined
						? body("dataRefusalOwnerPlaceMe")
						: body("dataRefusalOwnerPlacePersona", { worker: names.worker }),
			};
		case "table":
			return {
				title,
				body: body("dataRefusalTable", { table: subject.tableName }),
			};
		case "choices":
			return {
				title,
				body:
					surface === "search"
						? body("dataRefusalSearchChoices", {
								table: subject.tableName,
								input:
									names.input ?? runtimeMessage(language, "thisSearchField"),
							})
						: body("dataRefusalChoices", {
								table: subject.tableName,
								question:
									names.question ?? runtimeMessage(language, "thisQuestion"),
							}),
			};
		case "search-answers":
			return { title, body: body("dataRefusalSearchAnswers") };
		case "search-answers-not-loaded":
			return { title, body: body("dataRefusalSearchAnswersNotLoaded") };
		case "search-result-nul":
			return { title, body: body("dataRefusalSearchResultNul") };
		case "android-result-calculation":
			if (surface === "filter")
				return {
					title: body("dataRefusalAndroidFilterTitle"),
					body: body("dataRefusalFilterCalculation"),
				};
			return { title, body: body("dataRefusalAndroidResult") };
		case "search-opening-check":
			return {
				title,
				body: body("dataRefusalSearchOpeningCheck", { input: subject.input }),
			};
		case "starting-range":
			return {
				title,
				body: body("dataRefusalStartingRange", { input: subject.input }),
			};
		case "ambiguous-spinner-answer":
			return {
				title,
				body: body("dataRefusalSpinner", { input: subject.input }),
			};
		case "ambiguous-search-choice":
			return {
				title,
				body: body("dataRefusalAmbiguousSearchChoice", {
					input: subject.input,
				}),
			};
		case "starting-choice":
			return {
				title,
				body: body("dataRefusalStartingChoice", { input: subject.input }),
			};
		case "worker-information":
			return {
				title,
				body:
					names.worker === undefined
						? body("dataRefusalWorkerMe")
						: body("dataRefusalWorkerPersona", { worker: names.worker }),
			};
		case "other":
			return { title, body: body("dataRefusalOther") };
	}
}
