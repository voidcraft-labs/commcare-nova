import { getLanguagesTool } from "../lib/agent/tools/localization";
import { readSourceTool } from "../lib/agent/tools/media/readSource";
import {
	editWorkerGroupTool,
	getWorkerGroupsTool,
} from "../lib/agent/tools/workerGroups";
/**
 * Verifies that the SA's tool input schemas are accepted by the OpenAI
 * API — i.e. the model makes a tool call against each schema without the
 * request erroring.
 *
 * All SA tools run in **tool-input** mode (`tools[name].inputSchema`).
 * Tool use is NOT constrained-decoded, so there is no schema-grammar
 * compilation step and no per-array-item optional-field ceiling — the
 * `addFields` batch item carries ten optionals and is accepted on every
 * model. (Structured-output constraints apply to the `Output.object` path,
 * which these tools do not use, so they aren't exercised here.)
 *
 * Usage: `npx tsx scripts/test-schema.ts [design] [schema-name]`
 *   - Pass `design` to test against the production design-author model;
 *     default is the production Luna executor (cheap + fast —
 *     tool-input acceptance is the same across models).
 *   - Pass a schema name to test only that schema; omit to test every
 *     registered schema. Known names: `evaluateForm`, `startAppTest`,
 *     `continueAppTest`,
 *     `createLocation`,
 *     `updateLocation`, `addFields`, `addAutomations`, `updateAutomation`,
 *     `addCaseOperations`, `updateCaseOperation`, `getCaseOperations`,
 *     `removeCaseOperation`, `moveCaseOperation`, `getCaseProperty`,
 *     `removeCaseProperties`, `updateCaseProperty`,
 *     `setFieldOptionsSource`,
 *     `configureCaseList`, `configureCaseSelection`, `addCaseListColumns`, `updateCaseListColumn`,
 *     `removeCaseListColumn`, `reorderCaseListColumns`,
 *     `setCaseListFilter`, `setCaseListTile`, `addSearchInputs`, `updateSearchInput`,
 *     `removeSearchInput`, `reorderSearchInputs`,
 *     `setCaseSearchAdvanced`, `setCaseSearchDisplay`, `editField`,
 *     `moveField`, `createForm`, `createModule`, `updateModule`, `updateForm`,
 *     `setFormSections`, `configureConnect`, `addEntryPoint`, `updateEntryPoint`,
 *     `addFormLinks`, `updateFormLink`, `moveFormLink`, `removeFormLink`,
 *     `setFormOtherwise`,
 *     `renameCaseProperties`, `addLanguage`, `getTranslatableContent`,
 *     `updateTranslations`,
 *     `attachFieldMedia`, `attachOptionMedia`, `setMenuMedia`,
 *     `setAppLogo`, `listMediaAssets`,
 *     `removeMediaAsset`, `uploadMediaAsset`, `getLookupTables`,
 *     `getOrganization`, `getLookupTableRows`, `createLookupTable`, `updateLookupTable`,
 *     `editLookupColumns`, `editLookupRows`, `replaceLookupRows`,
 *     `removeLookupTable`, `updateApp`, `generateSchema`.
 */
import "./lib/loadEnv";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, isStepCount, tool } from "ai";
import type { z } from "zod";
import { authoringToolSchema } from "../lib/agent/authoring/toolSchema";
import { SHARED_TOOL_REGISTRY } from "../lib/agent/sharedToolRegistry";
import { addFieldsTool } from "../lib/agent/tools/addFields";
import {
	continueAppTestTool,
	startAppTestTool,
} from "../lib/agent/tools/appTests";
import {
	addAutomationsTool,
	updateAutomationTool,
} from "../lib/agent/tools/automations";
import { addCaseListColumnsTool } from "../lib/agent/tools/case-list-config/addCaseListColumns";
import { addSearchInputsTool } from "../lib/agent/tools/case-list-config/addSearchInputs";
import { configureCaseListTool } from "../lib/agent/tools/case-list-config/configureCaseList";
import { configureCaseSelectionTool } from "../lib/agent/tools/case-list-config/configureCaseSelection";
import { editSearchFilterTool } from "../lib/agent/tools/case-list-config/editSearchFilter";
import { removeCaseListColumnTool } from "../lib/agent/tools/case-list-config/removeCaseListColumn";
import { removeSearchInputTool } from "../lib/agent/tools/case-list-config/removeSearchInput";
import { reorderCaseListColumnsTool } from "../lib/agent/tools/case-list-config/reorderCaseListColumns";
import { reorderSearchInputsTool } from "../lib/agent/tools/case-list-config/reorderSearchInputs";
import { setCaseDetailTabsTool } from "../lib/agent/tools/case-list-config/setCaseDetailTabs";
import { setCaseListFilterTool } from "../lib/agent/tools/case-list-config/setCaseListFilter";
import { setCaseListTileTool } from "../lib/agent/tools/case-list-config/setCaseListTile";
import { updateCaseListColumnTool } from "../lib/agent/tools/case-list-config/updateCaseListColumn";
import { updateSearchInputTool } from "../lib/agent/tools/case-list-config/updateSearchInput";
import { addCaseOperationsTool } from "../lib/agent/tools/case-operations/addCaseOperations";
import { getCaseOperationsTool } from "../lib/agent/tools/case-operations/getCaseOperations";
import { moveCaseOperationTool } from "../lib/agent/tools/case-operations/moveCaseOperation";
import { removeCaseOperationTool } from "../lib/agent/tools/case-operations/removeCaseOperation";
import { updateCaseOperationTool } from "../lib/agent/tools/case-operations/updateCaseOperation";
import { configureProjectSearchTool } from "../lib/agent/tools/case-search-config/configureProjectSearch";
import { setCaseSearchAdvancedTool } from "../lib/agent/tools/case-search-config/setCaseSearchAdvanced";
import { setCaseSearchDisplayTool } from "../lib/agent/tools/case-search-config/setCaseSearchDisplay";
import {
	getCasePropertyTool,
	removeCasePropertiesTool,
	updateCasePropertyTool,
} from "../lib/agent/tools/caseProperties";
import { configureConnectTool } from "../lib/agent/tools/configureConnect";
import { createFormTool } from "../lib/agent/tools/createForm";
import { createModuleTool } from "../lib/agent/tools/createModule";
import { editFieldTool } from "../lib/agent/tools/editField";
import { editFormEntryTool } from "../lib/agent/tools/editFormEntry";
import {
	addEntryPointTool,
	updateEntryPointTool,
} from "../lib/agent/tools/entry-points";
import { evaluateFormTool } from "../lib/agent/tools/evaluateForm";
import { addFormLinksTool } from "../lib/agent/tools/form-links/addFormLinks";
import { moveFormLinkTool } from "../lib/agent/tools/form-links/moveFormLink";
import { removeFormLinkTool } from "../lib/agent/tools/form-links/removeFormLink";
import { setFormOtherwiseTool } from "../lib/agent/tools/form-links/setFormOtherwise";
import { updateFormLinkTool } from "../lib/agent/tools/form-links/updateFormLink";
import { generateSchemaTool } from "../lib/agent/tools/generateSchema";
import { getLookupTablesTool } from "../lib/agent/tools/getLookupTables";
import {
	addLanguageInputSchema,
	addLanguageTool,
	getTranslatableContentInputSchema,
	getTranslatableContentTool,
	removeLanguageTool,
	updateLanguageTool,
	updateTranslationsInputSchema,
	updateTranslationsTool,
} from "../lib/agent/tools/localization";
import {
	createLookupTableTool,
	editLookupColumnsTool,
	editLookupRowsTool,
	getLookupTableRowsTool,
	removeLookupTableTool,
	replaceLookupRowsTool,
	updateLookupTableTool,
} from "../lib/agent/tools/lookupTables";
import { attachFieldMediaTool } from "../lib/agent/tools/media/attachFieldMedia";
import { attachOptionMediaTool } from "../lib/agent/tools/media/attachOptionMedia";
import { listMediaAssetsTool } from "../lib/agent/tools/media/listMediaAssets";
import { removeMediaAssetTool } from "../lib/agent/tools/media/removeMediaAsset";
import { setAppLogoTool } from "../lib/agent/tools/media/setAppLogo";
import { setMenuMediaTool } from "../lib/agent/tools/media/setMenuMedia";
import { moveFieldTool } from "../lib/agent/tools/moveField";
import {
	addOrganizationLevelsTool,
	createLocationTool,
	getOrganizationTool,
	updateLocationTool,
	updateOrganizationLevelTool,
} from "../lib/agent/tools/organization";
import { renameCasePropertiesTool } from "../lib/agent/tools/renameCaseProperties";
import { setCaseTypeParentTool } from "../lib/agent/tools/setCaseTypeParent";
import { setFieldOptionsSourceTool } from "../lib/agent/tools/setFieldOptionsSource";
import { setFormSectionsTool } from "../lib/agent/tools/setFormSections";
import { updateAppTool } from "../lib/agent/tools/updateApp";
import { updateFormTool } from "../lib/agent/tools/updateForm";
import {
	updateModuleInputSchema,
	updateModuleTool,
} from "../lib/agent/tools/updateModule";
import { providerToolSchema } from "../lib/agent/wireSchemas";
import { uploadMediaAssetInputSchema } from "../lib/mcp/tools/uploadMediaAsset";
import { MODEL_ROLES, OPENAI_BASE_OPTIONS } from "../lib/models";

/**
 * One tool-input schema test: register the tool with a no-op `execute`,
 * prompt the model to call it, and treat a successful `generateText`
 * (the API accepted the schema and the model produced a tool call) as a
 * pass. The failure surface is whether the request errors.
 */
interface SchemaTest {
	readonly name: string;
	readonly description: string;
	readonly schema: z.ZodType;
	readonly prompt: string;
}

import {
	getPreviewSearchSettingsTool,
	setPreviewSearchSettingsTool,
} from "../lib/agent/tools/previewSearchSettings";

const SCHEMA_TESTS: readonly SchemaTest[] = [
	{
		name: "getPreviewSearchSettings",
		description: getPreviewSearchSettingsTool.description,
		schema: getPreviewSearchSettingsTool.inputSchema,
		prompt:
			"Use getPreviewSearchSettings to read the first page of this app's available Preview destinations.",
	},
	{
		name: "setPreviewSearchSettings",
		description: setPreviewSearchSettingsTool.description,
		schema: setPreviewSearchSettingsTool.inputSchema,
		prompt:
			"Use setPreviewSearchSettings for the local destination at revision 0. Change only the time zone to UTC, keeping existing matching rules and result limit.",
	},
	{
		name: "evaluateForm",
		description: evaluateFormTool.description,
		schema: evaluateFormTool.inputSchema,
		prompt:
			'Use evaluateForm on the form "Follow-up visit" in the module "Patients" on android with a scenario holding one patient record whose properties are case_name "Asha" and status "active".',
	},
	{
		name: "startAppTest",
		description: startAppTestTool.description,
		schema: startAppTestTool.inputSchema,
		prompt:
			'Use startAppTest with two sessions, "web" on web-apps and "phone" on android, whose purpose is checking that a registered patient appears in the follow-up list.',
	},
	{
		name: "continueAppTest",
		description: continueAppTestTool.description,
		schema: continueAppTestTool.inputSchema,
		prompt:
			'Use continueAppTest on test 11111111-1111-4111-8111-111111111111 at expectedStep 3 with one action that opens the records of the menu 22222222-2222-4222-8222-222222222222 (kind "records" naming its moduleUuid), which shows its forms on the app\'s first menu.',
	},
	{
		name: "createLocation",
		description: createLocationTool.description,
		schema: createLocationTool.inputSchema,
		prompt:
			'Use createLocation to add a place named "Riverside Clinic" at the level "Clinic", with the place property "Catchment population" set to 1200.',
	},
	{
		name: "updateLocation",
		description: updateLocationTool.description,
		schema: updateLocationTool.inputSchema,
		prompt:
			'Use updateLocation on the place "Riverside Clinic" to set the place property "Catchment population" to 1500.',
	},
	{
		name: "addFields",
		description: addFieldsTool.description,
		schema: addFieldsTool.inputSchema,
		prompt:
			'Use addFields with moduleUuid 11111111-1111-4111-8111-111111111111 and formUuid 22222222-2222-4222-8222-222222222222 to add a date field first_visit with calendar ethiopian and itemsPerRow "2", a single_select district with two choices and choiceLayout kind search with matchWords fuzzy, a group household with field_list true; inside it a text field head_name saving with caseWrite to the household case property head_name through via [{"identifier":"parent"}] only if changed; a single_select consent whose label has plain_label true, with two choices; and a repeat visits counting int(#form/visit_count) rows. Also add a text field result_from_meter with androidApp kind open-app, action org.example.meter.READ, send name device with the XPath literal 42, and receive no named results. Add a text field phone with keypad numbers, and a text field notes whose help text "Use *short* words" shows exactly as typed (plain_help true) and whose label is "Visit on {{= format-date(date(#form/visit_date), \'%e %b %Y\')}}".',
	},
	{
		name: "addAutomations",
		description: addAutomationsTool.description,
		schema: addAutomationsTool.inputSchema,
		prompt:
			'Use addAutomations to add a record-update automation named "Close inactive patients" for patient records. Match records whose status property equals inactive, close the matching record, and make no property updates or setup-only criteria.',
	},
	{
		name: "updateAutomation",
		description: updateAutomationTool.description,
		schema: updateAutomationTool.inputSchema,
		prompt:
			'Use updateAutomation to replace automation 11111111-1111-4111-8111-111111111111 with a record-update rule named "Close archived patients" for patient records. Match records whose status property equals archived, close the matching record, and make no property updates or setup-only criteria.',
	},
	{
		name: "addCaseOperations",
		description: addCaseOperationsTool.description,
		schema: addCaseOperationsTool.inputSchema,
		prompt:
			'Use addCaseOperations on the form "Follow-up visit" in the module "Patients" to add an update of the worker\'s own record (commcare-user) writing last_visit as the authored expression "today()".',
	},
	{
		name: "updateCaseOperation",
		description: updateCaseOperationTool.description,
		schema: updateCaseOperationTool.inputSchema,
		prompt:
			'Use updateCaseOperation on the form "Follow-up visit" in the module "Patients" to replace this form\'s own case change 33333333-3333-4333-8333-333333333333, keeping its writes and adding a write of visits as the authored expression "#case/visits + 1", and a write of visit_date to the parent household case through via [{"identifier":"parent"}] only if changed.',
	},
	{
		name: "getCaseOperations",
		description: getCaseOperationsTool.description,
		schema: getCaseOperationsTool.inputSchema,
		prompt:
			"Use getCaseOperations with moduleUuid 11111111-1111-4111-8111-111111111111 and formUuid 22222222-2222-4222-8222-222222222222 to read the form's case changes.",
	},
	{
		name: "removeCaseOperation",
		description: removeCaseOperationTool.description,
		schema: removeCaseOperationTool.inputSchema,
		prompt:
			"Use removeCaseOperation with moduleUuid 11111111-1111-4111-8111-111111111111 and formUuid 22222222-2222-4222-8222-222222222222 to remove the case change 33333333-3333-4333-8333-333333333333.",
	},
	{
		name: "moveCaseOperation",
		description: moveCaseOperationTool.description,
		schema: moveCaseOperationTool.inputSchema,
		prompt:
			"Use moveCaseOperation with moduleUuid 11111111-1111-4111-8111-111111111111 and formUuid 22222222-2222-4222-8222-222222222222 to move the case change 33333333-3333-4333-8333-333333333333 after the case change 44444444-4444-4444-8444-444444444444.",
	},
	{
		name: "setCaseTypeParent",
		description: setCaseTypeParentTool.description,
		schema: setCaseTypeParentTool.inputSchema,
		prompt:
			"Use setCaseTypeParent to add the supervisor link from visit to worker.",
	},
	{
		name: "getCaseProperty",
		description: getCasePropertyTool.description,
		schema: getCasePropertyTool.inputSchema,
		prompt: "Use getCaseProperty to read the patient record property age.",
	},
	{
		name: "removeCaseProperties",
		description: removeCasePropertiesTool.description,
		schema: removeCasePropertiesTool.inputSchema,
		prompt:
			"Use removeCaseProperties to remove the unused patient record properties old_score and legacy_id together.",
	},
	{
		name: "updateCaseProperty",
		description: updateCasePropertyTool.description,
		schema: updateCasePropertyTool.inputSchema,
		prompt:
			'Use updateCaseProperty to set the label of the patient record property age to "Age in years", keeping its other settings.',
	},
	{
		name: "setFieldOptionsSource",
		description: setFieldOptionsSourceTool.description,
		schema: setFieldOptionsSourceTool.inputSchema,
		prompt:
			'Use setFieldOptionsSource for the field patient in the form "Follow-up visit" in the module "Patients". Offer closed cases of all case types restored for the worker by name. Use optionsSource kind available-cases, status closed, and propertyMatch with property survey_ready, text yes, alternateProperty survey_phase, alternateText pending, and requireBoth true.',
	},
	{
		name: "updateModule",
		description: updateModuleTool.description,
		schema: updateModuleInputSchema,
		prompt:
			'Use updateModule with moduleUuid 11111111-1111-4111-8111-111111111111 to rename it to "Patients", give it its own screen (forms_in_menu_above null), and offer the registration form 22222222-2222-4222-8222-222222222222 on its case list with the button text "Register a new patient", going on with the new case after registering.',
	},
	{
		name: "editFormEntry",
		description: editFormEntryTool.description,
		schema: editFormEntryTool.inputSchema,
		prompt:
			"Use editFormEntry to add a manual choice named Receiving household to the Visits form in the Visits menu. The worker chooses a household from the Households list.",
	},
	{
		name: "updateForm",
		description: updateFormTool.description,
		schema: updateFormTool.inputSchema,
		prompt:
			"Use updateForm with moduleUuid 11111111-1111-4111-8111-111111111111 and formUuid 22222222-2222-4222-8222-222222222222 to preserve the submitted answer root survey, to close the case only when #form/outcome = 'done', and create the case only when #form/consent = 'yes'.",
	},
	{
		name: "setFormSections",
		description: setFormSectionsTool.description,
		schema: setFormSectionsTool.inputSchema,
		prompt:
			'Use setFormSections with moduleUuid 11111111-1111-4111-8111-111111111111 and formUuid 22222222-2222-4222-8222-222222222222 to put field 33333333-3333-4333-8333-333333333333 on a page titled "About the household" and field 44444444-4444-4444-8444-444444444444 on an untitled page.',
	},
	{
		name: "configureConnect",
		description: configureConnectTool.description,
		schema: configureConnectTool.inputSchema,
		prompt:
			"Use configureConnect to make this Android app serve both learning and delivery roles.",
	},
	{
		name: "addEntryPoint",
		description: addEntryPointTool.description,
		schema: addEntryPointTool.inputSchema,
		prompt:
			"Use addEntryPoint to add an entry point for the form with moduleUuid 11111111-1111-4111-8111-111111111111 and formUuid 22222222-2222-4222-8222-222222222222, with the id visit-form, that ignores display conditions.",
	},
	{
		name: "updateEntryPoint",
		description: updateEntryPointTool.description,
		schema: updateEntryPointTool.inputSchema,
		prompt:
			"Use updateEntryPoint on entryPointUuid 33333333-3333-4333-8333-333333333333 to change its id to home-visit and go back to ordinary display-condition checks.",
	},
	{
		name: "addFormLinks",
		description: addFormLinksTool.description,
		schema: addFormLinksTool.inputSchema,
		prompt:
			"Use addFormLinks with moduleUuid 11111111-1111-4111-8111-111111111111 and formUuid 22222222-2222-4222-8222-222222222222 to add one link with no condition whose target is the form with moduleUuid 33333333-3333-4333-8333-333333333333 and formUuid 44444444-4444-4444-8444-444444444444, and a second link with the condition #case/needs_review = 'yes' that starts this form again.",
	},
	{
		name: "updateFormLink",
		description: updateFormLinkTool.description,
		schema: updateFormLinkTool.inputSchema,
		prompt:
			"Use updateFormLink with moduleUuid 11111111-1111-4111-8111-111111111111, formUuid 22222222-2222-4222-8222-222222222222 and linkUuid 55555555-5555-4555-8555-555555555555 to point the link at the module with moduleUuid 33333333-3333-4333-8333-333333333333, with no condition.",
	},
	{
		name: "moveFormLink",
		description: moveFormLinkTool.description,
		schema: moveFormLinkTool.inputSchema,
		prompt:
			"Use moveFormLink with moduleUuid 11111111-1111-4111-8111-111111111111, formUuid 22222222-2222-4222-8222-222222222222 and linkUuid 55555555-5555-4555-8555-555555555555 to put that destination first.",
	},
	{
		name: "removeFormLink",
		description: removeFormLinkTool.description,
		schema: removeFormLinkTool.inputSchema,
		prompt:
			"Use removeFormLink with moduleUuid 11111111-1111-4111-8111-111111111111, formUuid 22222222-2222-4222-8222-222222222222 and linkUuid 55555555-5555-4555-8555-555555555555 to remove that destination.",
	},
	{
		name: "setFormOtherwise",
		description: setFormOtherwiseTool.description,
		schema: setFormOtherwiseTool.inputSchema,
		prompt:
			"Use setFormOtherwise with moduleUuid 11111111-1111-4111-8111-111111111111 and formUuid 22222222-2222-4222-8222-222222222222 so that when no destination runs the worker goes to the module's first screen.",
	},
	{
		name: "configureCaseList",
		description: configureCaseListTool.description,
		schema: configureCaseListTool.inputSchema,
		prompt:
			"Use configureCaseList with moduleUuid 11111111-1111-4111-8111-111111111111 to add a plain case_name column with columnUuid 33333333-3333-4333-8333-333333333333, use the three root search-display fields to set the title to Find a patient while clearing the other display slots, and set Results order to that column UUID, and set searchWorkflow to skipToResults.",
	},
	{
		name: "configureCaseSelection",
		description: configureCaseSelectionTool.description,
		schema: configureCaseSelectionTool.inputSchema,
		prompt:
			"Use configureCaseSelection for moduleUuid 11111111-1111-4111-8111-111111111111 on a Web Apps list whose only form closes the chosen cases and returns to the app home. Set automatic selection with a maximum of 101.",
	},
	{
		name: "addCaseListColumns",
		description: addCaseListColumnsTool.description,
		schema: addCaseListColumnsTool.inputSchema,
		prompt:
			"Use addCaseListColumns with moduleUuid 11111111-1111-4111-8111-111111111111 to add three plain columns: case_name with header Patient, status with header Status, and notes with header Notes and notOnList true.",
	},
	{
		name: "updateCaseListColumn",
		description: updateCaseListColumnTool.description,
		schema: updateCaseListColumnTool.inputSchema,
		prompt:
			"Use updateCaseListColumn with moduleUuid 11111111-1111-4111-8111-111111111111 and columnUuid 33333333-3333-4333-8333-333333333333, replacing it with a date column for dob with header Date of birth, pattern %Y-%m-%d and notOnList true.",
	},
	{
		name: "removeCaseListColumn",
		description: removeCaseListColumnTool.description,
		schema: removeCaseListColumnTool.inputSchema,
		prompt:
			"Use removeCaseListColumn with moduleUuid 11111111-1111-4111-8111-111111111111 and columnUuid 33333333-3333-4333-8333-333333333333.",
	},
	{
		name: "reorderCaseListColumns",
		description: reorderCaseListColumnsTool.description,
		schema: reorderCaseListColumnsTool.inputSchema,
		prompt:
			"Use reorderCaseListColumns with moduleUuid 11111111-1111-4111-8111-111111111111 and columnUuids [44444444-4444-4444-8444-444444444444, 33333333-3333-4333-8333-333333333333].",
	},
	{
		name: "editSearchFilter",
		description: editSearchFilterTool.description,
		schema: editSearchFilterTool.inputSchema,
		prompt:
			"Add one indexed-fallback order filter for priority, ascending, to module 11111111-1111-4111-8111-111111111111. Search opens on results for one record type and has no search fields or separate order.",
	},
	{
		name: "setCaseListFilter",
		description: setCaseListFilterTool.description,
		schema: setCaseListFilterTool.inputSchema,
		prompt:
			"Use setCaseListFilter with moduleUuid 11111111-1111-4111-8111-111111111111 to set a comparison: the patient case status property equals the literal string open.",
	},
	{
		name: "setCaseDetailTabs",
		description: setCaseDetailTabsTool.description,
		schema: setCaseDetailTabsTool.inputSchema,
		prompt:
			"Use setCaseDetailTabs on module 11111111-1111-4111-8111-111111111111 to put field 33333333-3333-4333-8333-333333333333 in a new tab called Visit.",
	},
	{
		name: "setCaseListTile",
		description: setCaseListTileTool.description,
		schema: setCaseListTileTool.inputSchema,
		prompt:
			"Use setCaseListTile with moduleUuid 11111111-1111-4111-8111-111111111111 to lay the case list out as a tile that stays on screen once its case is chosen, placing fieldUuid 33333333-3333-4333-8333-333333333333 across the full width of the top row and fieldUuid 44444444-4444-4444-8444-444444444444 on the left half of the second row.",
	},
	{
		name: "addSearchInputs",
		description: addSearchInputsTool.description,
		schema: addSearchInputsTool.inputSchema,
		prompt:
			"Use addSearchInputs with moduleUuid 11111111-1111-4111-8111-111111111111 to add a simple search input named patient_name_input labeled Patient name type text targeting case property case_name.",
	},
	{
		name: "updateSearchInput",
		description: updateSearchInputTool.description,
		schema: updateSearchInputTool.inputSchema,
		prompt:
			"Use updateSearchInput with moduleUuid 11111111-1111-4111-8111-111111111111 and searchInputUuid 33333333-3333-4333-8333-333333333333, replacing it with a simple search input named region labeled Region type text targeting case property region.",
	},
	{
		name: "removeSearchInput",
		description: removeSearchInputTool.description,
		schema: removeSearchInputTool.inputSchema,
		prompt:
			"Use removeSearchInput with moduleUuid 11111111-1111-4111-8111-111111111111 and searchInputUuid 33333333-3333-4333-8333-333333333333.",
	},
	{
		name: "reorderSearchInputs",
		description: reorderSearchInputsTool.description,
		schema: reorderSearchInputsTool.inputSchema,
		prompt:
			"Use reorderSearchInputs with moduleUuid 11111111-1111-4111-8111-111111111111 and searchInputUuids [44444444-4444-4444-8444-444444444444, 33333333-3333-4333-8333-333333333333].",
	},
	{
		name: "configureProjectSearch",
		description: configureProjectSearchTool.description,
		schema: configureProjectSearchTool.inputSchema,
		prompt:
			"Choose an existing project search with UUID 22222222-2222-4222-8222-222222222222 for module 11111111-1111-4111-8111-111111111111. It sends region as the fixed text north. Keep existing field matching.",
	},
	{
		name: "setCaseSearchAdvanced",
		description: setCaseSearchAdvancedTool.description,
		schema: setCaseSearchAdvancedTool.inputSchema,
		prompt:
			"Use setCaseSearchAdvanced with moduleUuid 11111111-1111-4111-8111-111111111111 to clear the excluded owner ids (null), open the menu on searchFirst, and turn formsReadSearch on.",
	},
	{
		name: "setCaseSearchDisplay",
		description: setCaseSearchDisplayTool.description,
		schema: setCaseSearchDisplayTool.inputSchema,
		prompt:
			'Use setCaseSearchDisplay with moduleUuid 11111111-1111-4111-8111-111111111111 to show no search title ({ "kind": "none" }) and clear every other display slot (null).',
	},
	/* `editField` carries the new `help` slot — re-tested here to confirm
	 * the edit-patch schema still compiles within the tool-input limits
	 * after the addition. The `addFields` structured-output test above
	 * stays at 8 optionals (help is edit-only), so it's the ceiling
	 * canary; this is the regression guard for the schema that grew. */
	{
		name: "editField",
		description: editFieldTool.description,
		schema: editFieldTool.inputSchema,
		prompt:
			"Use editField with moduleUuid 11111111-1111-4111-8111-111111111111, formUuid 22222222-2222-4222-8222-222222222222, and fieldUuid 33333333-3333-4333-8333-333333333333 to set its help text to 'Enter the patient's full legal name.' and set caseWrite to null, and set plain_label to true. Set androidApp kind open-app, action org.example.meter.READ, send no values, and receive result named measurement into question 44444444-4444-4444-8444-444444444444. Set plain_help to true.",
	},
	{
		name: "moveField",
		description: moveFieldTool.description,
		schema: moveFieldTool.inputSchema,
		prompt:
			"Use moveField with moduleUuid 11111111-1111-4111-8111-111111111111 and formUuid 22222222-2222-4222-8222-222222222222 to move fieldUuid 33333333-3333-4333-8333-333333333333 after afterFieldUuid 44444444-4444-4444-8444-444444444444 in its submitted values only, keeping its screen position.",
	},
	{
		name: "createForm",
		description: createFormTool.description,
		schema: createFormTool.inputSchema,
		prompt:
			'Use createForm with moduleUuid 11111111-1111-4111-8111-111111111111 to add a registration form named "Register patient" as the menu\'s registration from the case list, with the button text "Register a new patient". Turn text formatting off for the whole form (plain_text true).',
	},
	{
		name: "createModule",
		description: createModuleTool.description,
		schema: createModuleTool.inputSchema,
		prompt:
			'Use createModule to add a module named "Households" with case type household and the purpose "Manage household registrations and visits", showing its case list as its menu item labelled "All households". Forms and case-list refinements will be added separately.',
	},
	{
		name: "renameCaseProperties",
		description: renameCasePropertiesTool.description,
		schema: renameCasePropertiesTool.inputSchema,
		prompt:
			'Use renameCaseProperties with the complete simultaneous relation [{caseType: "patient", from: "phone", to: "primary_phone"}, {caseType: "patient", from: "primary_phone", to: "phone"}].',
	},
	{
		name: "generateSchema",
		description: generateSchemaTool.description,
		schema: generateSchemaTool.inputSchema,
		prompt:
			"Use generateSchema to record one case type patient carrying properties case_name (labeled 'Full name') and village (labeled 'Village').",
	},
	{
		name: "getLanguages",
		description: getLanguagesTool.description,
		schema: getLanguagesTool.inputSchema,
		prompt: "Use getLanguages to read the first page of named installations.",
	},
	{
		name: "updateApp",
		description: updateAppTool.description,
		schema: updateAppTool.inputSchema,
		prompt:
			"Use updateApp to name the app 'Village Health', set it to run only on Android, and turn its incomplete forms list on.",
	},
	/* Language tools — the two identity-object schemas most exposed to
	 * provider-side normalization: the nested refined identity with
	 * nullable-optional script/region (addLanguage) and the identity
	 * inside a discriminated-union batch item (updateTranslations). */
	{
		name: "addLanguage",
		description: addLanguageTool.description,
		schema: addLanguageInputSchema,
		prompt:
			"Use addLanguage to add Mandarin Chinese written in the Simplified script with Singapore conventions: language cmn, script Hans, region SG. Omit copyFrom so it seeds from the source language.",
	},
	{
		name: "removeLanguage",
		description: removeLanguageTool.description,
		schema: removeLanguageTool.inputSchema,
		prompt:
			'Use removeLanguage to remove the project language with the exact code "qaa".',
	},
	{
		name: "updateLanguage",
		description: updateLanguageTool.description,
		schema: updateLanguageTool.inputSchema,
		prompt:
			"Use updateLanguage to move French (fra) just after Spanish (spa) in the app's language order.",
	},
	{
		name: "getTranslatableContent",
		description: getTranslatableContentTool.description,
		schema: getTranslatableContentInputSchema,
		prompt:
			"Use getTranslatableContent for the language spa (no script, no region) to read only the units whose role is case-list-registration-label, the first page.",
	},
	{
		name: "updateTranslations",
		description: updateTranslationsTool.description,
		schema: updateTranslationsInputSchema,
		prompt:
			'Use updateTranslations for the language spa (no script, no region) with one set operation: unitId "tu1:4:demo", expectedSourceFingerprint exactly source-v1:text:"Name" (including the quotes), and the string value "Nombre".',
	},
	/* Project data tools — only these changed schemas need a live provider
	 * acceptance check for the lookup-table authoring unit. Keep every prompt
	 * self-contained: execution is a no-op, so durable identities need only be
	 * canonical examples. */
	{
		name: "getLookupTables",
		description: getLookupTablesTool.description,
		schema: getLookupTablesTool.inputSchema,
		prompt:
			"Use getLookupTables to read the first page of Project data tables.",
	},
	{
		name: "addOrganizationLevels",
		description: addOrganizationLevelsTool.description,
		schema: addOrganizationLevelsTool.inputSchema,
		prompt: "Use addOrganizationLevels to create a clinic level.",
	},
	{
		name: "updateOrganizationLevel",
		description: updateOrganizationLevelTool.description,
		schema: updateOrganizationLevelTool.inputSchema,
		prompt:
			"Use updateOrganizationLevel to change stock tracking at the clinic level.",
	},
	{
		name: "getOrganization",
		description: getOrganizationTool.description,
		schema: getOrganizationTool.inputSchema,
		prompt: "Use getOrganization to read this app's levels and places.",
	},
	{
		name: "getLookupTableRows",
		description: getLookupTableRowsTool.description,
		schema: getLookupTableRowsTool.inputSchema,
		prompt:
			"Use getLookupTableRows for tableId 11111111-1111-4111-8111-111111111111 and project columns 22222222-2222-4222-8222-222222222222 and 33333333-3333-4333-8333-333333333333.",
	},
	{
		name: "createLookupTable",
		description: createLookupTableTool.description,
		schema: createLookupTableTool.inputSchema,
		prompt:
			'Use createLookupTable to create a Regions table tagged regions with columns keyed code (wireName code, label Code, dataType text) and name (wireName name, label Name, dataType text), and one row containing code "north" and name "North".',
	},
	{
		name: "updateLookupTable",
		description: updateLookupTableTool.description,
		schema: updateLookupTableTool.inputSchema,
		prompt:
			'Use updateLookupTable for tableId 11111111-1111-4111-8111-111111111111 at expectedTableRevision "4" to rename it Regions and tag it regions.',
	},
	{
		name: "editLookupColumns",
		description: editLookupColumnsTool.description,
		schema: editLookupColumnsTool.inputSchema,
		prompt:
			'Use editLookupColumns for tableId 11111111-1111-4111-8111-111111111111 at expectedTableRevision "4" with one add operation: key district and column {wireName: "district", label: "District", dataType: "text"}.',
	},
	{
		name: "getWorkerGroups",
		description: getWorkerGroupsTool.description,
		schema: getWorkerGroupsTool.inputSchema,
		prompt: "Find groups named North with getWorkerGroups.",
	},
	{
		name: "editWorkerGroup",
		description: editWorkerGroupTool.description,
		schema: editWorkerGroupTool.inputSchema,
		prompt:
			'Create a worker group named North with no details that shares cases at Project revision "3". Use operationId 11111111-1111-4111-8111-111111111111.',
	},
	{
		name: "editLookupRows",
		description: editLookupRowsTool.description,
		schema: editLookupRowsTool.inputSchema,
		prompt:
			'Use editLookupRows for tableId 11111111-1111-4111-8111-111111111111 at expectedTableRevision "7" with one add operation whose cells contain {columnId: "22222222-2222-4222-8222-222222222222", value: "north"}.',
	},
	{
		name: "replaceLookupRows",
		description: replaceLookupRowsTool.description,
		schema: replaceLookupRowsTool.inputSchema,
		prompt:
			'Use replaceLookupRows for tableId 11111111-1111-4111-8111-111111111111 at expectedTableRevision "7" with one row whose cells contain {columnId: "22222222-2222-4222-8222-222222222222", value: "north"}.',
	},
	{
		name: "removeLookupTable",
		description: removeLookupTableTool.description,
		schema: removeLookupTableTool.inputSchema,
		prompt:
			'Use removeLookupTable for tableId 11111111-1111-4111-8111-111111111111 at expectedTableRevision "9".',
	},
	/* Media tools — each new tool's input schema, exercised against the
	 * compiler. The `Media` bundle is three optionals on a non-array
	 * object, so the 8-optional array-item ceiling doesn't apply, but we
	 * test anyway per the segment's gate. */
	{
		name: "attachFieldMedia",
		description: attachFieldMediaTool.description,
		schema: attachFieldMediaTool.inputSchema,
		prompt:
			"Use attachFieldMedia with two attachments in one call: under moduleUuid 11111111-1111-4111-8111-111111111111 and formUuid 22222222-2222-4222-8222-222222222222, set fieldUuid 33333333-3333-4333-8333-333333333333 label image to asset 55555555-5555-4555-8555-555555555555, and fieldUuid 44444444-4444-4444-8444-444444444444 help audio to asset 66666666-6666-4666-8666-666666666666.",
	},
	{
		name: "attachOptionMedia",
		description: attachOptionMediaTool.description,
		schema: attachOptionMediaTool.inputSchema,
		prompt:
			"Use attachOptionMedia with two attachments in one call: under moduleUuid 11111111-1111-4111-8111-111111111111 and formUuid 22222222-2222-4222-8222-222222222222, on fieldUuid 33333333-3333-4333-8333-333333333333 set optionUuid 44444444-4444-4444-8444-444444444444 image to asset 66666666-6666-4666-8666-666666666666 and optionUuid 55555555-5555-4555-8555-555555555555 image to asset 77777777-7777-4777-8777-777777777777.",
	},
	{
		name: "setMenuMedia",
		description: setMenuMediaTool.description,
		schema: setMenuMediaTool.inputSchema,
		prompt:
			"Use setMenuMedia with four items in one call: set moduleUuid 11111111-1111-4111-8111-111111111111 icon to the built-in household icon, formUuid 22222222-2222-4222-8222-222222222222 under that moduleUuid to the built-in register icon, that module's case list item (target case-list-menu-item) to the built-in household icon, and the Register button on that module's case list (target case-list-registration) to the built-in register icon. Clear the module’s audio label with null. Set useDefaultFile.icon true on the module and leave the other audio labels as they are.",
	},
	{
		name: "setAppLogo",
		description: setAppLogoTool.description,
		schema: setAppLogoTool.inputSchema,
		prompt:
			"Use setAppLogo to set the app logo to asset 11111111-1111-1111-1111-111111111111.",
	},
	{
		name: "readSource",
		description: readSourceTool.description,
		schema: readSourceTool.inputSchema,
		prompt: "Use readSource to read the first page of requirements.pdf.",
	},
	{
		name: "listMediaAssets",
		description: listMediaAssetsTool.description,
		schema: listMediaAssetsTool.inputSchema,
		prompt: "Use listMediaAssets to list every image asset.",
	},
	{
		name: "removeMediaAsset",
		description: removeMediaAssetTool.description,
		schema: removeMediaAssetTool.inputSchema,
		prompt:
			"Use removeMediaAsset to delete asset 11111111-1111-1111-1111-111111111111.",
	},
	{
		name: "uploadMediaAsset",
		description: "Upload a media file to the library from inline base64 bytes.",
		schema: uploadMediaAssetInputSchema,
		prompt:
			"Use uploadMediaAsset to upload logo.png (image/png) with the base64 contents aGVsbG8=.",
	},
];

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) {
	console.error("Set OPENAI_API_KEY");
	process.exit(1);
}

const openai = createOpenAI({ apiKey });
const args = process.argv.slice(2);
const useDesignModel = args.includes("design");
const explicitName = args.find((a) => a !== "design");
const model = useDesignModel
	? MODEL_ROLES.architect.modelId
	: MODEL_ROLES.followUpEditor.modelId;

const tests = explicitName
	? SCHEMA_TESTS.filter((t) => t.name === explicitName)
	: SCHEMA_TESTS;

if (tests.length === 0) {
	console.error(`Unknown schema name: ${explicitName}`);
	console.error(`Known names: ${SCHEMA_TESTS.map((t) => t.name).join(", ")}`);
	process.exit(1);
}

console.log(`Testing with ${model}...`);

/* Wrap the loop in an async IIFE — `tsx` transpiles to CJS, which
 * rejects top-level `await`. The IIFE preserves per-test sequential
 * ordering so the per-line console output stays readable. */
(async () => {
	let exitCode = 0;
	for (const test of tests) {
		/* Exercise the exact production projection: a shared tool reaches the
		 * model through the authoring boundary, anything else through the wire
		 * projection. */
		const inputSchema = SHARED_TOOL_REGISTRY.some(
			(entry) => entry.saName === test.name,
		)
			? authoringToolSchema(test.name, test.schema).inputSchema
			: providerToolSchema(test.schema);
		const size = JSON.stringify(inputSchema.jsonSchema).length;
		console.log(`\n${test.name}: ${size} chars`);

		const controller = new AbortController();
		const timer = setTimeout(() => {
			console.log("TIMEOUT (180s)");
			controller.abort();
		}, 180000);

		try {
			const r = await generateText({
				model: openai(model),
				tools: {
					[test.name]: tool({
						description: test.description,
						inputSchema,
						// Mirrors production (`solutionsArchitect.ts` wrappers): opt
						// out of Responses strict-mode normalization so optionals
						// stay omittable.
						strict: false,
						execute: async () => "ok",
					}),
				},
				/* `isStepCount(2)` lets the model emit a tool call + its
				 * tool-result response without looping into a second tool
				 * call; a `tool-calls` finishReason confirms the schema was
				 * accepted and the model produced valid input. */
				stopWhen: isStepCount(2),
				instructions:
					"Use the supplied tool with reasonable arguments to satisfy the prompt.",
				prompt: test.prompt,
				// Each named check authorizes at most two requests, one per step.
				maxRetries: 0,
				maxOutputTokens: 1024,
				abortSignal: controller.signal,
				providerOptions: { openai: OPENAI_BASE_OPTIONS },
			});
			clearTimeout(timer);
			console.log(
				`PASS (${r.usage.inputTokens}/${r.usage.outputTokens} tokens, finishReason=${r.finishReason})`,
			);
		} catch (e) {
			clearTimeout(timer);
			const err = e as { responseBody?: string; message?: string };
			console.log(
				"FAIL:",
				(err.responseBody ?? err.message ?? "").slice(0, 500),
			);
			exitCode = 1;
		}
	}

	process.exit(exitCode);
})();
