/** CommCare HQ's JSON lookup resources for the project space `clinic` on India, as a publish reads and writes them. */
import type { MockAgent } from "undici";
import { readHttpRequestBody } from "@/__tests__/helpers/httpPeer";

const HOST = "https://india.commcarehq.org";

function fail(): never {
	throw new Error("Expected a value");
}

/**
 * CommCare HQ's lookup resources for the project space, kept as state and
 * answered as `fixtures/resources/v0_1.py` and `v0_6.py` answer: the table
 * list and detail with each field's properties, a create answered 201 with
 * no body, a row create appended at the largest rank plus one and answered
 * with the saved row, `FixtureResource`'s rows in rank order (one value per
 * field as a string where every field holds one, else `field_list`), and
 * each row's detail. `answer` lets a case lose an answer: a write it names
 * still lands, and is answered 500, which says nothing of whether it did; a
 * read it names is answered 500 and read nothing. `drop` loses a request
 * before CommCare HQ reads it: nothing is done, and it is answered 500 as a
 * lost answer is. `after` runs once a request has done its work and before
 * its answer goes back, as something happening in Nova, or a person's edit
 * in CommCare HQ (`edit`), between two requests.
 *
 * Every request is kept in `exchanges` with the answer the model gave, and
 * every person's edit in CommCare HQ the case makes (`edit`) in its place
 * among them, so `proof/hq/test_lookup_json_publish.py` can send the same
 * requests to CommCare HQ's own resources and hold each answer Nova's
 * publish read to the one HQ gives.
 */
export function jsonLookupPeer(
	peer: MockAgent,
	answer: {
		readOnly?: boolean;
		stopsBeforeRestore?: boolean;
		mayEditData?: () => boolean;
		lose?: (method: string, path: string) => boolean;
		drop?: (method: string, path: string) => boolean;
		after?: (method: string, path: string) => Promise<void>;
	} = {},
) {
	type Row = {
		id: string;
		table: string;
		sortKey: number;
		fields: Record<
			string,
			{ field_value: string; properties: Record<string, string> }[]
		>;
		attributes: Record<string, string>;
	};
	const tables = new Map<string, Record<string, unknown>>();
	const rows = new Map<string, Row>();
	const writes: string[] = [];
	const exchanges: JsonLookupExchange[] = [];
	let minted = 0;
	const mint = () => (++minted).toString(16).padStart(32, "0");
	const api = "/a/clinic/api/";
	const ordered = (table: string) =>
		[...rows.values()]
			.filter((row) => row.table === table)
			.sort((a, b) => a.sortKey - b.sortKey || (a.id < b.id ? -1 : 1));
	if (!answer.readOnly)
		peer
			.get(HOST)
			.intercept({
				path: (path) => path.startsWith(`${api}device-log/v1/?`),
				method: "GET",
			})
			.reply(() =>
				answer.mayEditData?.() === false
					? { statusCode: 403, data: "" }
					: { statusCode: 200, data: { objects: [] } },
			)
			.persist();
	peer
		.get(HOST)
		.intercept({
			path: (path) =>
				path.startsWith(`${api}lookup_table`) ||
				path.startsWith(`${api}fixture/v1/`),
			method: /^(GET|POST|PUT|DELETE)$/,
		})
		.reply(async (opts) => {
			const url = new URL(opts.path, HOST);
			const path = url.pathname;
			const sent = await readHttpRequestBody(opts);
			const body = sent.length === 0 ? undefined : JSON.parse(sent.toString());
			const exchange = {
				kind: "request" as const,
				method: opts.method,
				path: `${path}${url.search}`,
				body: body ?? null,
			};
			if (answer.drop?.(opts.method, path)) {
				exchanges.push({
					...exchange,
					status: 500,
					answer: null,
					lost: "request",
				});
				return { statusCode: 500, data: "" };
			}
			if (opts.method !== "GET") writes.push(`${opts.method} ${path}`);
			const answered = handle(opts.method, url, path, body);
			const lost = answer.lose?.(opts.method, path) ?? false;
			exchanges.push({
				...exchange,
				status: answered.statusCode,
				answer: answered.data === "" ? null : structuredClone(answered.data),
				...(lost && { lost: "answer" as const }),
			});
			await answer.after?.(opts.method, path);
			return lost ? { statusCode: 500, data: "" } : answered;
		})
		.persist();
	if (!answer.stopsBeforeRestore) {
		const escapeFixtureText = (value: string) =>
			value
				.replaceAll("&", "&amp;")
				.replaceAll("<", "&lt;")
				.replaceAll('"', "&quot;");
		const attributes = (value: Record<string, string>) =>
			Object.entries(value)
				.map(([name, text]) => ` ${name}="${escapeFixtureText(text)}"`)
				.join("");
		peer
			.get(HOST)
			.intercept({
				path: "/a/clinic/phone/restore/?overwrite_cache=true",
				method: "GET",
			})
			.reply(() => {
				const fixtures = [...tables.values()]
					.map((definition) => {
						const tag = definition.tag as string;
						const fields = definition.fields as { field_name: string }[];
						const rowAttributes = definition.item_attributes as string[];
						const entries = ordered(definition.id as string)
							.map((row) => {
								const details = Object.fromEntries(
									rowAttributes.map((name) => [name, row.attributes[name]]),
								);
								const values = fields
									.flatMap(({ field_name: name }) =>
										(
											row.fields[name] ?? [{ field_value: "", properties: {} }]
										).map(
											({ field_value, properties }) =>
												`<${name}${attributes(properties)}>${escapeFixtureText(field_value)}</${name}>`,
										),
									)
									.join("");
								return `<${tag}${attributes(details)}>${values}</${tag}>`;
							})
							.join("");
						return `<fixture id="item-list:${tag}" user_id="editor-id"><${tag}_list>${entries}</${tag}_list></fixture>`;
					})
					.join("");
				return {
					statusCode: 200,
					data: `<OpenRosaResponse xmlns="http://openrosa.org/http/response"><message nature="ota_restore_success"/><Sync xmlns="http://commcarehq.org/sync"><restore_id>current</restore_id></Sync><Registration xmlns="http://openrosa.org/user/registration"><username>account</username><uuid>editor-id</uuid><user_data><data key="commcare_user_type">web</data><data key="commcare_project">clinic</data></user_data></Registration>${fixtures}</OpenRosaResponse>`,
				};
			})
			.persist();
	}
	/** A person's edit of a row in CommCare HQ, kept among the exchanges. */
	function edit(change: JsonLookupHqEdit) {
		const row = rows.get(change.rowId) ?? fail();
		if (change.kind === "delete-row") rows.delete(change.rowId);
		else row.fields = structuredClone(change.fields);
		exchanges.push(structuredClone(change));
	}
	function handle(
		method: string,
		url: URL,
		path: string,
		// biome-ignore lint/suspicious/noExplicitAny: a parsed request body
		body: any,
	): { statusCode: number; data: string | Record<string, unknown> } {
		if (path === `${api}lookup_table/v1/` && method === "GET")
			return {
				statusCode: 200,
				data: { objects: [...tables.values()], meta: { next: null } },
			};
		if (path === `${api}lookup_table/v1/` && method === "POST") {
			if ([...tables.values()].some((t) => t.tag === body.tag))
				return { statusCode: 400, data: "" };
			const id = mint();
			tables.set(id, { id, ...body });
			return { statusCode: 201, data: "" };
		}
		const tableDetail = path.match(/lookup_table\/v1\/([a-f0-9]{32})\/$/);
		if (tableDetail && method === "PUT") {
			const id = tableDetail[1] ?? "";
			if (tables.get(id)?.tag !== body.tag)
				return { statusCode: 400, data: "" };
			tables.set(id, { id, ...body });
			return { statusCode: 204, data: "" };
		}
		if (tableDetail && method === "GET") {
			const table = tables.get(tableDetail[1] ?? "");
			return table
				? { statusCode: 200, data: table }
				: { statusCode: 404, data: "" };
		}
		if (path === `${api}lookup_table_item/v2/` && method === "POST") {
			const ranks = ordered(body.data_type_id).map((row) => row.sortKey);
			const row: Row = {
				id: mint(),
				table: body.data_type_id,
				sortKey: ranks.length === 0 ? 0 : Math.max(...ranks) + 1,
				fields: Object.fromEntries(
					Object.entries(
						body.fields as Record<
							string,
							{ field_list: Row["fields"][string] }
						>,
					).map(([name, value]) => [name, value.field_list]),
				),
				attributes: body.item_attributes,
			};
			rows.set(row.id, row);
			return {
				statusCode: 201,
				data: {
					id: row.id,
					data_type_id: row.table,
					sort_key: row.sortKey,
					fields: body.fields,
					item_attributes: row.attributes,
				},
			};
		}
		const rowDetail = path.match(/lookup_table_item\/v[12]\/([a-f0-9]{32})\/$/);
		if (rowDetail && method === "GET") {
			const row = rows.get(rowDetail[1] ?? "");
			if (!row) return { statusCode: 404, data: "" };
			return {
				statusCode: 200,
				data: {
					id: row.id,
					data_type_id: row.table,
					sort_key: row.sortKey,
					item_attributes: row.attributes,
					fields: Object.fromEntries(
						Object.entries(row.fields).map(([name, list]) => [
							name,
							{ field_list: list },
						]),
					),
				},
			};
		}
		if (path === `${api}fixture/v1/` && method === "GET") {
			const table = tables.get(url.searchParams.get("fixture_type_id") ?? "");
			const held = table ? ordered(table.id as string) : [];
			const offset = Number(url.searchParams.get("offset") ?? "0");
			const limit = Number(
				url.searchParams.get("limit") ?? String(held.length),
			);
			return {
				statusCode: 200,
				data: {
					meta: {
						next: null,
						total_count: held.length,
						...(url.searchParams.has("offset") && { offset }),
					},
					objects: held.slice(offset, offset + limit).map((row) => {
						const scalar = Object.values(row.fields).every(
							(list) => list.length === 1,
						);
						return {
							id: row.id,
							fixture_type: table?.tag,
							fields: Object.fromEntries(
								Object.entries(row.fields).map(([name, list]) => [
									name,
									scalar ? list[0]?.field_value : { field_list: list },
								]),
							),
						};
					}),
				},
			};
		}
		const putRow = path.match(/lookup_table_item\/v2\/([a-f0-9]{32})\/$/);
		if (putRow && method === "PUT") {
			const row = rows.get(putRow[1] ?? "");
			if (!row || row.table !== body.data_type_id)
				return { statusCode: 404, data: "" };
			row.sortKey = body.sort_key;
			row.fields = Object.fromEntries(
				Object.entries(
					body.fields as Record<string, { field_list: Row["fields"][string] }>,
				).map(([name, value]) => [name, value.field_list]),
			);
			row.attributes = body.item_attributes;
			/* The v0.6 row resource returns data (`always_return_data`): the
			 * saved row, answered 200 (`proof/hq/test_lookup_json_publish.py`). */
			return {
				statusCode: 200,
				data: {
					id: row.id,
					data_type_id: row.table,
					sort_key: row.sortKey,
					fields: body.fields,
					item_attributes: row.attributes,
				},
			};
		}
		if (putRow && method === "DELETE") {
			if (!rows.delete(putRow[1] ?? "")) return { statusCode: 404, data: "" };
			return { statusCode: 204, data: "" };
		}
		return { statusCode: 404, data: "" };
	}
	return { tables, rows, writes, exchanges, edit };
}

/** A person's edit of one row in CommCare HQ's table page, between Nova's requests. */
export type JsonLookupHqEdit =
	| { readonly kind: "delete-row"; readonly rowId: string }
	| {
			readonly kind: "edit-row";
			readonly rowId: string;
			readonly fields: Record<
				string,
				{ field_value: string; properties: Record<string, string> }[]
			>;
	  };

/** One request the JSON peer answered, or one edit a person made in CommCare HQ. */
export type JsonLookupExchange =
	| {
			readonly kind: "request";
			readonly method: string;
			readonly path: string;
			readonly body: unknown;
			readonly status: number;
			readonly answer: unknown;
			/** The answer never reached Nova, or the request never reached CommCare HQ. */
			readonly lost?: "answer" | "request";
	  }
	| JsonLookupHqEdit;
