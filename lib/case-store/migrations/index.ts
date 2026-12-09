import * as deploymentEntryPoints from "./20260904000000_deployment_entry_points";
import * as entryPointHandles from "./20260904010000_entry_point_handles";
import * as deploymentPushTokens from "./20260906000000_deployment_push_tokens";
import * as designTurnSteps from "./20260911010000_design_turn_steps";
import * as retireDesignContinuationReceipts from "./20260911020000_retire_design_continuation_receipts";
import * as retiredDesignSessions from "./20260913000000_retired_design_sessions";
import * as designConformanceReports from "./20260913010000_design_conformance_reports";
import * as authoringPlans from "./20260914000000_authoring_plans";
import * as authoringWorkspaces from "./20260914010000_authoring_workspaces";
import * as lookupAuthoringReceipts from "./20260914020000_lookup_authoring_receipts";
import * as authoringEvents from "./20260914030000_authoring_events";
import * as modelStepAccounting from "./20260914040000_model_step_accounting";
import * as organizationAuthoringReceipts from "./20260914050000_organization_authoring_receipts";
import * as completeFoldSnapshots from "./20260914060000_complete_fold_snapshots";
import * as authoringFormat from "./20260914070000_authoring_format";
import * as authoringFoldHorizon from "./20260914080000_authoring_fold_horizon";
import * as retireBetterAuth17Bridge from "./20260919000000_retire_better_auth_17_bridge";
import * as appTestSessions from "./20260920000000_app_test_sessions";
import * as reviewFocus from "./20260921000000_review_focus";
import * as sharedAuthoring from "./20260927000000_shared_authoring";
import * as appTestRequests from "./20260930000000_app_test_requests";
import * as authoringReviewContinuation from "./20260930010000_authoring_review_continuation";
import * as appTestDisposalConstraints from "./20260930020000_app_test_disposal_constraints";
import * as appTestLookupDefinitions from "./20261004000000_app_test_lookup_definitions";
import * as threadInputRounds from "./20261009010000_thread_input_rounds";
import * as threadSelectedSources from "./20261009020000_thread_selected_sources";
import * as hqRoundTripFoldHorizon from "./20261015000000_hq_round_trip_fold_horizon";
import * as appMigrationNotices from "./20261015010000_app_migration_notices";
import * as hqRoundTripDeploymentLedger from "./20261015020000_hq_round_trip_deployment_ledger";
import * as appSettings from "./20261015030000_app_settings";
import * as hqRoundTripExpressionsFoldHorizon from "./20261020000000_hq_round_trip_expressions_fold_horizon";
import * as hqRoundTripPlatformsWebAppsRead from "./20261101000000_hq_round_trip_platforms_web_apps_read";
import * as hqRoundTripPlatformsFormEntrySync from "./20261101010000_hq_round_trip_platforms_form_entry_sync";
import * as hqRoundTripPlatformsMediaFormat from "./20261101020000_hq_round_trip_platforms_media_format";
import * as retireCaseExpressionIndexes from "./20261111000000_retire_case_expression_indexes";
import * as fixedCaseScopeIndexes from "./20261111010000_fixed_case_scope_indexes";
import * as incrementalTranscripts from "./20261112000000_incremental_transcripts";
import * as retainedConversationSources from "./20261112010000_retained_conversation_sources";
import * as hqRoundTripLookupNames from "./20261113000000_hq_round_trip_lookup_names";
import * as hqBringInLedger from "./20261201000000_hq_bring_in_ledger";
import * as hqChangesAppChangeKind from "./20261201010000_hq_changes_app_change_kind";
import * as hqBringInProjectData from "./20261202000000_hq_bring_in_project_data";
import * as lookupXmlNames from "./20261203000000_lookup_xml_names";
import * as hqInstallationProfiles from "./20261203040000_hq_installation_profiles";
import * as deploymentFoldReferences from "./20261204000000_deployment_fold_references";
import * as lookupOccurrences from "./20261205000000_lookup_occurrences";
import * as lookupGenerations from "./20261206000000_lookup_generations";
import * as lookupCellValues from "./20261206010000_lookup_cell_values";
import * as workerAssignments from "./20261207000000_worker_assignments";
import * as exportArtifacts from "./20261207040000_export_artifacts";
import * as organizationPlacePages from "./20261207050000_organization_place_pages";
import * as userSettingsConnectionEpoch from "./20261207060000_user_settings_connection_epoch";
import * as lookupJsonDestinations from "./20261207070000_lookup_json_destinations";
import * as connectActivityRoles from "./20261208000000_connect_activity_roles";
import * as caseIndexHistory from "./20261208020000_case_index_history";
import * as previewSearchSettings from "./20261208050000_preview_search_settings";
import * as projectSearchBindings from "./20261208060000_project_search_bindings";
import * as previewWebActivity from "./20261208100000_preview_web_activity";
import * as allowClearedCaseName from "./20261208200000_allow_cleared_case_name";
import * as preserveEmptyCaseDates from "./20261208500000_preserve_empty_case_dates";
import * as hqRoundTripComplete from "./20261209000000_hq_round_trip_complete";
import * as retainHqReviewCoordinates from "./20261210050000_retain_hq_review_coordinates";
import * as keepRecoveredCaseKeys from "./20261210065000_keep_recovered_case_keys";
import * as holdTargetCaseNamespaces from "./20261210075000_hold_target_case_namespaces";
// Case-store migration set + provider.
//
// Static (import-based) `MigrationProvider` rather than Kysely's
// `FileMigrationProvider`: the migrations run in three environments — the
// production migrate entrypoint (bundled by esbuild into a single CJS file,
// where `fs`-walking a `migrationFolder` path would not resolve), the
// testcontainers harness, and `npm run dev` — and a static import map works
// identically in all three with no filesystem assumptions. Adding a migration
// is one import + one record entry here.
//
// Keys are the migration names Kysely records in its `kysely_migration`
// ledger; they sort lexicographically, so the timestamp prefix preserves
// apply order. The first two entries are idempotent *adoption baselines* (see
// `lib/case-store/migrate.ts` + each module's header); later entries are normal
// forward-only migrations.

import type { Migration, MigrationProvider } from "kysely/migration";
import * as baseline from "./20260505152732_baseline";
import * as addCaseNameColumn from "./20260506022302_add_case_name_column";
import * as addCasesProjectId from "./20260627000000_add_cases_project_id";
import * as addCaseTypeSchemasSyncedSeq from "./20260630000000_add_case_type_schemas_synced_seq";
import * as appState from "./20260708000000_app_state";
import * as addCasesExternalId from "./20260709000000_add_cases_external_id";
import * as addActualCost from "./20260710000000_add_actual_cost";
import * as chatStreamChunks from "./20260713000000_chat_stream_chunks";
import * as threadsFirstClass from "./20260714000000_threads_first_class";
import * as openaiModelIds from "./20260719000000_openai_model_ids";
import * as dropActualCost from "./20260720000000_drop_actual_cost";
import * as parkedCaseValues from "./20260721000000_parked_case_values";
import * as setAsideReview from "./20260722000000_set_aside_review";
import * as lookupTables from "./20260722053000_lookup_tables";
import * as lookupReferenceInfrastructure from "./20260722060000_lookup_reference_infrastructure";
import * as runtimeReaderRollout from "./20260722080000_runtime_reader_rollout";
import * as runHolderNonce from "./20260722120000_run_holder_nonce";
import * as mediaReferenceIndexState from "./20260722140000_media_reference_index_state";
import * as mediaUploadAliases from "./20260722203000_media_upload_aliases";
import * as lookupReferenceFloors from "./20260723120000_lookup_reference_floors";
import * as opaqueCaseIds from "./20260724030000_opaque_case_ids";
import * as caseOperationsFlag from "./20260724130000_case_operations_flag";
import * as removeLookupRolloutApparatus from "./20260725000000_remove_lookup_rollout_apparatus";
import * as clearLegacyNullNonceHolders from "./20260725060000_clear_legacy_null_nonce_holders";
import * as blueprintUserEntities from "./20260725120000_blueprint_user_entities";
import * as formAttachments from "./20260726000000_form_attachments";
import * as sequenceIsArrayPosition from "./20260727120000_sequence_is_array_position";
import * as canonicalIdentityFoundation from "./20260728000000_canonical_identity_foundation";
import * as caseSchemaIndexConvergence from "./20260728010000_case_schema_index_convergence";
import * as caseTypeSchemaRetirement from "./20260802000000_case_type_schema_retirement";
import * as organizationModel from "./20260802010000_organization_model";
import * as automations from "./20260803010000_automations";
import * as chatRecoveryBreadcrumbs from "./20260805010000_chat_recovery_breadcrumbs";
import * as deployments from "./20260806000000_deployments";
import * as designChangeSets from "./20260807000000_design_change_sets";
import * as designArtifacts from "./20260808000000_design_artifacts";
import * as designSessions from "./20260809000000_design_sessions";
import * as designOrchestration from "./20260810000000_design_orchestration";
import * as designArtifactWorkspaces from "./20260810010000_design_artifact_workspaces";
import * as executorAttemptRecovery from "./20260811000000_executor_attempt_recovery";
import * as designModelContexts from "./20260811010000_design_model_contexts";
import * as designIdentityHandles from "./20260811020000_design_identity_handles";
import * as sliceAttemptBudgetClaims from "./20260811030000_slice_attempt_budget_claims";
import * as modelStepUsageAccounts from "./20260811040000_model_step_usage_accounts";
import * as sliceAttemptWallClock from "./20260813000000_slice_attempt_wall_clock";
import * as designIdentityHandleReferences from "./20260813010000_design_identity_handle_references";
import * as workerPropertyCoordinate from "./20260813020000_worker_property_coordinate";
import * as designDispositionStatusNames from "./20260813030000_design_disposition_status_names";
import * as designCompositionHandleKinds from "./20260814000000_design_composition_handle_kinds";
import * as executorNativeCalls from "./20260814010000_executor_native_calls";
import * as appLocalization from "./20260815000000_app_localization";
import * as designLocalization from "./20260815010000_design_localization";
import * as deploymentResourcePush from "./20260818010000_deployment_resource_push";
import * as deploymentLocationResources from "./20260819000000_deployment_location_resources";
import * as deploymentWorkerResources from "./20260820000000_deployment_worker_resources";
import * as caseIndexTargetType from "./20260825000000_case_index_target_type";
import * as betterAuth17RollingDeployBridge from "./20260829000000_better_auth_17_rolling_deploy_bridge";
import * as designLookupMaterialization from "./20260829010000_design_lookup_materialization";
import * as designLookupHandleKinds from "./20260830000000_design_lookup_handle_kinds";
import * as hqRoundTripPlatformsAndroidCaptureSize from "./20261101025000_hq_round_trip_platforms_android_capture_size";
import * as hqRoundTripPlatformsMediaFormatValidated from "./20261101030000_hq_round_trip_platforms_media_format_validated";
import * as caseWritesPublishPlacement from "./20261110000000_hq_round_trip_case_writes_publish_placement";
import * as caseWritesCommtrackConfirmation from "./20261110010000_hq_round_trip_case_writes_commtrack_confirmation";
import * as caseWritesFoldHorizon from "./20261110020000_hq_round_trip_case_writes_fold_horizon";
import * as hqRoundTripCompletionHorizon from "./20261208000002_hq_round_trip_completion_horizon";
import * as authoringWorkspaceFold from "./20261208000003_authoring_workspace_fold";
import * as formOpeningData from "./20261208010000_form_opening_data";
import * as casesLocationId from "./20261208030000_cases_location_id";
import * as linkedCaseProperties from "./20261210000000_linked_case_properties";
import * as caseModifier from "./20261210005000_case_modifier";
import * as deviceDecimalText from "./20261210005100_device_decimal_text";
import * as deviceDateText from "./20261210005200_device_date_text";
import * as coreNumberText from "./20261210010000_core_number_text";
import * as submittedPropertyValues from "./20261210020000_submitted_property_values";
import * as restoredCaseTypeIndex from "./20261210030000_restored_case_type_index";

import * as previewCaseSelections from "./20261210030001_preview_case_selections";
import * as androidPreviewCallouts from "./20261210030002_android_preview_callouts";
import * as deviceReceiptOrder from "./20261210040000_device_receipt_order";
import * as workerProfileOrigin from "./20261210055000_worker_profile_origin";
import * as deviceFloatMath from "./20261210060000_device_float_math";
import * as deviceUtf16Text from "./20261210070000_device_utf16_text";
import * as submittedCloseWorker from "./20261210080000_submitted_close_worker";
import * as previewRestoreOrder from "./20261210090000_preview_restore_order";
import * as savedCaseProperties from "./20261210100000_saved_case_properties";

import * as hqPhoneticSearch from "./20261211000000_hq_phonetic_search";
import * as hqFuzzySearchText from "./20261211001000_hq_fuzzy_search_text";
import * as lookupJsonComparison from "./20261211002000_lookup_json_comparison";
import * as hqGeoSearch from "./20261211003000_hq_geo_search";
import * as lookupJsonDefinitionWrites from "./20261211004000_lookup_json_definition_writes";
import * as lookupRewriteCoordination from "./20261211005000_lookup_rewrite_coordination";
import * as assignedLookupPublishReviews from "./20261211006000_assigned_lookup_publish_reviews";
import * as lookupWorkbookUploads from "./20261211007000_lookup_workbook_uploads";
import * as lookupWorkbookOwnerObservations from "./20261211008000_lookup_workbook_owner_observations";
import * as lookupWorkbookOwnerNames from "./20261211009000_lookup_workbook_owner_names";
import * as workbookOwnerDirectorySnapshots from "./20261211010000_workbook_owner_directory_snapshots";
import * as workbookRecheckProgress from "./20261211011000_workbook_recheck_progress";
import * as workbookRecoveryReview from "./20261211012000_workbook_recovery_review";
import * as lookupFixtureLayout from "./20261211013000_lookup_fixture_layout";
import * as lookupSourcePropertyValues from "./20261211014000_lookup_source_property_values";
import * as lookupDormantRowValues from "./20261211015000_lookup_dormant_row_values";
import * as lookupExactInventoryProgress from "./20261211016000_lookup_exact_inventory_progress";
import * as lookupRetainedDestination from "./20261211017000_lookup_retained_destination";
import * as lookupNativeDistribution from "./20261211018000_lookup_native_distribution";
import * as lookupRetainedOwnerEdges from "./20261211019000_lookup_retained_owner_edges";
import * as lookupAssignmentJournal from "./20261211020000_lookup_assignment_journal";
import * as caseMath from "./20261211021000_case_math";
import * as caseUtf16Rewrite from "./20261211022000_case_utf16_rewrite";
import * as caseStringSequences from "./20261211023000_case_string_sequences";
import * as caseVerhoeff from "./20261211024000_case_verhoeff";
import * as caseCompressedIds from "./20261211025000_case_compressed_ids";
import * as caseJsonProperty from "./20261211026000_case_json_property";
import * as deviceLoneSurrogate from "./20261211030000_device_lone_surrogate";
import * as deviceTextArgument from "./20261211031000_device_text_argument";
import * as deviceRaisingFunctionsPerRow from "./20261211032000_device_raising_functions_per_row";

export const CANONICAL_IDENTITY_FOUNDATION_MIGRATION_NAME =
	"20260728000000_canonical_identity_foundation";

/** Migration name → module, in apply order (lexicographic by key). */
export const caseStoreMigrations: Record<string, Migration> = {
	"20261004000000_app_test_lookup_definitions": appTestLookupDefinitions,
	"20260930020000_app_test_disposal_constraints": appTestDisposalConstraints,
	"20260930010000_authoring_review_continuation": authoringReviewContinuation,
	"20260930000000_app_test_requests": appTestRequests,
	"20260927000000_shared_authoring": sharedAuthoring,
	"20260920000000_app_test_sessions": appTestSessions,
	"20260921000000_review_focus": reviewFocus,
	"20260914010000_authoring_workspaces": authoringWorkspaces,
	"20260914030000_authoring_events": authoringEvents,
	"20260914020000_lookup_authoring_receipts": lookupAuthoringReceipts,
	"20260505152732_baseline": baseline,
	"20260506022302_add_case_name_column": addCaseNameColumn,
	"20260627000000_add_cases_project_id": addCasesProjectId,
	"20260630000000_add_case_type_schemas_synced_seq":
		addCaseTypeSchemasSyncedSeq,
	"20260708000000_app_state": appState,
	"20260709000000_add_cases_external_id": addCasesExternalId,
	"20260710000000_add_actual_cost": addActualCost,
	"20260713000000_chat_stream_chunks": chatStreamChunks,
	"20260714000000_threads_first_class": threadsFirstClass,
	"20260719000000_openai_model_ids": openaiModelIds,
	"20260720000000_drop_actual_cost": dropActualCost,
	"20260721000000_parked_case_values": parkedCaseValues,
	"20260722000000_set_aside_review": setAsideReview,
	"20260722053000_lookup_tables": lookupTables,
	"20260722060000_lookup_reference_infrastructure":
		lookupReferenceInfrastructure,
	"20260722080000_runtime_reader_rollout": runtimeReaderRollout,
	"20260722120000_run_holder_nonce": runHolderNonce,
	"20260722140000_media_reference_index_state": mediaReferenceIndexState,
	"20260722203000_media_upload_aliases": mediaUploadAliases,
	"20260723120000_lookup_reference_floors": lookupReferenceFloors,
	"20260724030000_opaque_case_ids": opaqueCaseIds,
	"20260724130000_case_operations_flag": caseOperationsFlag,
	"20260725000000_remove_lookup_rollout_apparatus":
		removeLookupRolloutApparatus,
	"20260725060000_clear_legacy_null_nonce_holders": clearLegacyNullNonceHolders,
	"20260725120000_blueprint_user_entities": blueprintUserEntities,
	"20260726000000_form_attachments": formAttachments,
	"20260727120000_sequence_is_array_position": sequenceIsArrayPosition,
	[CANONICAL_IDENTITY_FOUNDATION_MIGRATION_NAME]: canonicalIdentityFoundation,
	"20260728010000_case_schema_index_convergence": caseSchemaIndexConvergence,
	"20260802000000_case_type_schema_retirement": caseTypeSchemaRetirement,
	"20260802010000_organization_model": organizationModel,
	"20260803010000_automations": automations,
	"20260805010000_chat_recovery_breadcrumbs": chatRecoveryBreadcrumbs,
	"20260806000000_deployments": deployments,
	"20260807000000_design_change_sets": designChangeSets,
	"20260808000000_design_artifacts": designArtifacts,
	"20260809000000_design_sessions": designSessions,
	"20260810000000_design_orchestration": designOrchestration,
	"20260810010000_design_artifact_workspaces": designArtifactWorkspaces,
	"20260811000000_executor_attempt_recovery": executorAttemptRecovery,
	"20260811010000_design_model_contexts": designModelContexts,
	"20260811020000_design_identity_handles": designIdentityHandles,
	"20260811030000_slice_attempt_budget_claims": sliceAttemptBudgetClaims,
	"20260811040000_model_step_usage_accounts": modelStepUsageAccounts,
	"20260813000000_slice_attempt_wall_clock": sliceAttemptWallClock,
	"20260813010000_design_identity_handle_references":
		designIdentityHandleReferences,
	"20260813020000_worker_property_coordinate": workerPropertyCoordinate,
	"20260813030000_design_disposition_status_names":
		designDispositionStatusNames,
	"20260814000000_design_composition_handle_kinds":
		designCompositionHandleKinds,
	"20260814010000_executor_native_calls": executorNativeCalls,
	"20260815000000_app_localization": appLocalization,
	"20260815010000_design_localization": designLocalization,
	"20260818010000_deployment_resource_push": deploymentResourcePush,
	"20260819000000_deployment_location_resources": deploymentLocationResources,
	"20260820000000_deployment_worker_resources": deploymentWorkerResources,
	"20260825000000_case_index_target_type": caseIndexTargetType,
	"20260829000000_better_auth_17_rolling_deploy_bridge":
		betterAuth17RollingDeployBridge,
	"20260829010000_design_lookup_materialization": designLookupMaterialization,
	"20260830000000_design_lookup_handle_kinds": designLookupHandleKinds,
	"20260904000000_deployment_entry_points": deploymentEntryPoints,
	"20260904010000_entry_point_handles": entryPointHandles,
	"20260906000000_deployment_push_tokens": deploymentPushTokens,
	"20260911010000_design_turn_steps": designTurnSteps,
	"20260911020000_retire_design_continuation_receipts":
		retireDesignContinuationReceipts,
	"20260913000000_retired_design_sessions": retiredDesignSessions,
	"20260914000000_authoring_plans": authoringPlans,
	"20260914040000_model_step_accounting": modelStepAccounting,
	"20260914050000_organization_authoring_receipts":
		organizationAuthoringReceipts,
	"20260914060000_complete_fold_snapshots": completeFoldSnapshots,
	"20260914070000_authoring_format": authoringFormat,
	"20260914080000_authoring_fold_horizon": authoringFoldHorizon,
	"20260913010000_design_conformance_reports": designConformanceReports,
	"20260919000000_retire_better_auth_17_bridge": retireBetterAuth17Bridge,
	"20261009010000_thread_input_rounds": threadInputRounds,
	"20261009020000_thread_selected_sources": threadSelectedSources,
	"20261015000000_hq_round_trip_fold_horizon": hqRoundTripFoldHorizon,
	"20261015010000_app_migration_notices": appMigrationNotices,
	"20261015020000_hq_round_trip_deployment_ledger": hqRoundTripDeploymentLedger,
	"20261015030000_app_settings": appSettings,
	"20261020000000_hq_round_trip_expressions_fold_horizon":
		hqRoundTripExpressionsFoldHorizon,
	"20261101000000_hq_round_trip_platforms_web_apps_read":
		hqRoundTripPlatformsWebAppsRead,
	"20261101010000_hq_round_trip_platforms_form_entry_sync":
		hqRoundTripPlatformsFormEntrySync,
	"20261101020000_hq_round_trip_platforms_media_format":
		hqRoundTripPlatformsMediaFormat,
	"20261101025000_hq_round_trip_platforms_android_capture_size":
		hqRoundTripPlatformsAndroidCaptureSize,
	"20261101030000_hq_round_trip_platforms_media_format_validated":
		hqRoundTripPlatformsMediaFormatValidated,
	"20261110000000_hq_round_trip_case_writes_publish_placement":
		caseWritesPublishPlacement,
	"20261110010000_hq_round_trip_case_writes_commtrack_confirmation":
		caseWritesCommtrackConfirmation,
	"20261110020000_hq_round_trip_case_writes_fold_horizon":
		caseWritesFoldHorizon,
	"20261111000000_retire_case_expression_indexes": retireCaseExpressionIndexes,
	"20261111010000_fixed_case_scope_indexes": fixedCaseScopeIndexes,
	"20261112000000_incremental_transcripts": incrementalTranscripts,
	"20261112010000_retained_conversation_sources": retainedConversationSources,
	"20261113000000_hq_round_trip_lookup_names": hqRoundTripLookupNames,
	"20261201000000_hq_bring_in_ledger": hqBringInLedger,
	"20261201010000_hq_changes_app_change_kind": hqChangesAppChangeKind,
	"20261202000000_hq_bring_in_project_data": hqBringInProjectData,
	"20261203000000_lookup_xml_names": lookupXmlNames,
	"20261203040000_hq_installation_profiles": hqInstallationProfiles,
	"20261204000000_deployment_fold_references": deploymentFoldReferences,
	"20261205000000_lookup_occurrences": lookupOccurrences,
	"20261206000000_lookup_generations": lookupGenerations,
	"20261206010000_lookup_cell_values": lookupCellValues,
	"20261207000000_worker_assignments": workerAssignments,
	"20261207040000_export_artifacts": exportArtifacts,
	"20261207050000_organization_place_pages": organizationPlacePages,
	"20261207060000_user_settings_connection_epoch": userSettingsConnectionEpoch,
	"20261207070000_lookup_json_destinations": lookupJsonDestinations,
	"20261208000000_connect_activity_roles": connectActivityRoles,
	"20261208000002_hq_round_trip_completion_horizon":
		hqRoundTripCompletionHorizon,
	"20261208000003_authoring_workspace_fold": authoringWorkspaceFold,
	"20261208010000_form_opening_data": formOpeningData,
	"20261208020000_case_index_history": caseIndexHistory,
	"20261208030000_cases_location_id": casesLocationId,
	"20261208050000_preview_search_settings": previewSearchSettings,
	"20261208060000_project_search_bindings": projectSearchBindings,
	"20261208100000_preview_web_activity": previewWebActivity,
	"20261208200000_allow_cleared_case_name": allowClearedCaseName,
	"20261208500000_preserve_empty_case_dates": preserveEmptyCaseDates,
	"20261209000000_hq_round_trip_complete": hqRoundTripComplete,
	"20261210000000_linked_case_properties": linkedCaseProperties,
	"20261210005000_case_modifier": caseModifier,
	"20261210005100_device_decimal_text": deviceDecimalText,
	"20261210005200_device_date_text": deviceDateText,
	"20261210010000_core_number_text": coreNumberText,
	"20261210020000_submitted_property_values": submittedPropertyValues,
	"20261210030000_restored_case_type_index": restoredCaseTypeIndex,
	"20261210030001_preview_case_selections": previewCaseSelections,
	"20261210030002_android_preview_callouts": androidPreviewCallouts,
	"20261210040000_device_receipt_order": deviceReceiptOrder,
	"20261210050000_retain_hq_review_coordinates": retainHqReviewCoordinates,
	"20261210055000_worker_profile_origin": workerProfileOrigin,
	"20261210060000_device_float_math": deviceFloatMath,
	"20261210065000_keep_recovered_case_keys": keepRecoveredCaseKeys,
	"20261210070000_device_utf16_text": deviceUtf16Text,
	"20261210075000_hold_target_case_namespaces": holdTargetCaseNamespaces,
	"20261210080000_submitted_close_worker": submittedCloseWorker,
	"20261210090000_preview_restore_order": previewRestoreOrder,
	"20261210100000_saved_case_properties": savedCaseProperties,
	"20261211000000_hq_phonetic_search": hqPhoneticSearch,
	"20261211001000_hq_fuzzy_search_text": hqFuzzySearchText,
	"20261211002000_lookup_json_comparison": lookupJsonComparison,
	"20261211003000_hq_geo_search": hqGeoSearch,
	"20261211004000_lookup_json_definition_writes": lookupJsonDefinitionWrites,
	"20261211005000_lookup_rewrite_coordination": lookupRewriteCoordination,
	"20261211006000_assigned_lookup_publish_reviews":
		assignedLookupPublishReviews,
	"20261211007000_lookup_workbook_uploads": lookupWorkbookUploads,
	"20261211008000_lookup_workbook_owner_observations":
		lookupWorkbookOwnerObservations,
	"20261211009000_lookup_workbook_owner_names": lookupWorkbookOwnerNames,
	"20261211010000_workbook_owner_directory_snapshots":
		workbookOwnerDirectorySnapshots,
	"20261211011000_workbook_recheck_progress": workbookRecheckProgress,
	"20261211012000_workbook_recovery_review": workbookRecoveryReview,
	"20261211013000_lookup_fixture_layout": lookupFixtureLayout,
	"20261211014000_lookup_source_property_values": lookupSourcePropertyValues,
	"20261211015000_lookup_dormant_row_values": lookupDormantRowValues,
	"20261211016000_lookup_exact_inventory_progress":
		lookupExactInventoryProgress,
	"20261211017000_lookup_retained_destination": lookupRetainedDestination,
	"20261211018000_lookup_native_distribution": lookupNativeDistribution,
	"20261211019000_lookup_retained_owner_edges": lookupRetainedOwnerEdges,
	"20261211020000_lookup_assignment_journal": lookupAssignmentJournal,
	"20261211021000_case_math": caseMath,
	"20261211022000_case_utf16_rewrite": caseUtf16Rewrite,
	"20261211023000_case_string_sequences": caseStringSequences,
	"20261211024000_case_verhoeff": caseVerhoeff,
	"20261211025000_case_compressed_ids": caseCompressedIds,
	"20261211026000_case_json_property": caseJsonProperty,
	"20261211030000_device_lone_surrogate": deviceLoneSurrogate,
	"20261211031000_device_text_argument": deviceTextArgument,
	"20261211032000_device_raising_functions_per_row":
		deviceRaisingFunctionsPerRow,
};

export const caseStoreMigrationProvider: MigrationProvider = {
	getMigrations: async () => caseStoreMigrations,
};
