export const lookupWorkbookPartBytes = 256 * 1024;

/** The request header that carries, URI-encoded JSON, the review a workbook
 *  part is uploaded under (`app/api/projects/[projectId]/lookup/tables/
 *  [tableId]/workbook-uploads/[uploadId]/route.ts`). */
export const lookupWorkbookReviewHeader = "x-nova-workbook-review";
