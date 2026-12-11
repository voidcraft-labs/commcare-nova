/**
 * The longest identifier the case store makes for `uuid(n)`. A case list
 * filter, sort or column, a count and a case change read `uuid(n)` in SQL,
 * once for each case the read reaches, in the one database every Project
 * shares, and the work grows with `n` for every case. The store stops a read
 * past this length (`lib/case-store/sql/compileExpression.ts::randomBase36`)
 * and Preview says so in its own sentence. Preview's form engine runs in the
 * author's own browser and makes any length, as Core does
 * (`PropertyUtils.java::genGUID`).
 *
 * This module imports nothing: the XPath worker bundle has a size cap, and
 * Preview's copy reads this constant.
 */
export const PREVIEW_UUID_LENGTH_LIMIT = 10_000;
