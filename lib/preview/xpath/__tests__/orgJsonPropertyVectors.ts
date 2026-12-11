/**
 * `json-property(json, key)` as pinned CommCare Core answers it: Core runs
 * `new JSONObject(json).getString(key)` and answers `''` on any
 * `JSONException` (`XPathJsonPropertyFunc.java::getJsonProperty`), with
 * org.json 20251224, the version commcare-core's `build.gradle` pins. Each
 * answer here is what that jar returned for the input, run as Core runs it.
 * Preview's reader (`javaRosaJson.ts`) and the case store's
 * (`20261211026000_case_json_property.ts`) are both held to them.
 */
export const ORG_JSON_PROPERTY_VECTORS: readonly {
	readonly name: string;
	readonly json: string;
	readonly key: string;
	readonly answer: string;
}[] = [
	{
		name: "a \\u escape with a plus sign",
		json: '{"a":"\\u+041"}',
		key: "a",
		answer: "A",
	},
	{
		name: "a \\u escape with a minus sign, cast to a char",
		json: '{"a":"\\u-041"}',
		key: "a",
		answer: "\uffbf",
	},
	{
		name: "a \\u escape in Arabic-Indic digits",
		json: '{"a":"\\u\u0660\u0660\u0664\u0661"}',
		key: "a",
		answer: "A",
	},
	{
		name: "a \\u escape in full-width hexadecimal letters",
		json: '{"a":"\\u\uff26\uff2641"}',
		key: "a",
		answer: "\uff41",
	},
	{
		name: "a \\u escape whose sign takes one of its four units",
		json: '{"a":"\\u+0041"}',
		key: "a",
		answer: "\u00041",
	},
	{
		name: "a \\u escape of digits beyond the BMP",
		json: '{"a":"\\u\ud835\udfce\ud835\udfce41"}',
		key: "a",
		answer: "",
	},
	{
		name: "a number with a full-width digit",
		json: '{"a":1\uff12}',
		key: "a",
		answer: "",
	},
	{
		name: "a token that opens with a non-ASCII digit",
		json: '{"a":\u0663}',
		key: "a",
		answer: "\u0663",
	},
	{
		name: "a key that is a number in Arabic-Indic digits",
		json: '{1\u0662:"v"}',
		key: "12",
		answer: "v",
	},
	{
		name: "a negative key whose zero leads a non-ASCII digit",
		json: '{-0\u0663:"v"}',
		key: "-3",
		answer: "v",
	},
	{
		name: "a decimal key in Arabic-Indic digits",
		json: '{1.\u0663:"v"}',
		key: "1.3",
		answer: "v",
	},
	{
		name: "a decimal key with a suffix Double.valueOf cannot read",
		json: '{1.\u0663f:"v"}',
		key: "1.\u0663f",
		answer: "v",
	},
	{
		name: "a key with an ASCII leading zero",
		json: '{03:"v"}',
		key: "03",
		answer: "v",
	},
	{
		name: "an array a second comma ends",
		json: '{"b":"x","a":[1,,}',
		key: "b",
		answer: "x",
	},
	{
		name: "an array a second comma ends, then a bracket",
		json: '{"b":"x","a":[1,,]}',
		key: "b",
		answer: "",
	},
	{
		name: "an array a second comma ends before the wanted key",
		json: '{"a":[1,,} ,"b":"x"}',
		key: "b",
		answer: "",
	},
	{
		name: "an array of a leading comma and a second comma",
		json: '{"b":"x","a":[,,1]}',
		key: "b",
		answer: "",
	},
	{
		name: "a nested array a second comma ends",
		json: '{"b":"x","a":[[1,,},2]}',
		key: "b",
		answer: "",
	},
	{
		name: "a value nested 1,500 deep",
		json: `{"b":"x","a":${'[{"k":'.repeat(1500)}1${"}]".repeat(1500)}}`,
		key: "b",
		answer: "x",
	},
];
