/** Six doublings allow a single occurrence to run 64 times per row.
 * Shared by Preview's case store and XPath worker. Keep this module
 * dependency-free so the worker never imports the database compiler. */
export const MAX_LIST_REPLAYS = 6;
