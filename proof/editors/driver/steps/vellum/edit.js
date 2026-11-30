// Between opening and saving, an "add-questions" edit creates the named
// questions through the designer. A "builder-model" edit changes the label of
// the question at `path` set to `label` in the form's default language, or,
// where the edit names a `property`, that property of the question set to
// `value`. The argument is {path, label, way} or {path, property, value, way}.
// `way` says how the edit is made: "builder-model" sets it through the form
// builder's own object for the question. A label is set on its itext item
// (`javaRosa/itext.js::ItextItem.set` with no language named), which sets the
// default language's text and every other language whose text is empty or
// equal to the default's before it, as `itextWidget.js`'s
// `defaultLanguage-itext-changed` listener does when a person types into the
// default language's field. A property is set on the question's properties
// (`mug.p`), as Vellum's own bulk action sets a question's Default Value to
// `#case/<property>` (`core.js::defaultMatchingQuestionsToCaseProperties`).
// The builder's own Save, pressed after this step (save.js), writes the form
// either way. Returns what the edit left: {edited, way, value}, or
// {edited: false, reason}.
// An "itemset-query" edit uses the named select's advanced data source
// dialog to change its query while keeping the instance and item refs.
({ path, label, way, property, value, questions }) => {
	const $ = window.proofVellumHost.jQuery;
	const vellum = $("#formdesigner").vellum("get");
	const core = vellum.data.core;
	if (core.formLoadingFailed)
		return { edited: false, reason: "the form did not load" };
	if (way === "add-questions") {
		const added = [];
		for (const spec of questions) {
			// The Add Question toolbar uses this same entry point. It checks
			// the enabled types and the permitted insertion position.
			const parent = spec.parent ? core.form.getMugByPath(spec.parent) : null;
			if (spec.parent && !parent)
				return { edited: false, reason: `No group at ${spec.parent}` };
			const created = vellum.addQuestion(spec.type, "last", parent);
			if (!created)
				return { edited: false, reason: `Vellum could not add ${spec.type}` };
			created.p.nodeID = spec.id;
			const held = { type: created.__className, id: created.p.nodeID };
			if (spec.parent) held.parent = created.parentMug?.hashtagPath;
			if (spec.label !== undefined) {
				const item = created.p.labelItext;
				if (!item) return { edited: false, reason: `No label for ${spec.id}` };
				item.set(spec.label, "default");
				held.label = item.get("default");
			}
			if (spec.properties) {
				held.properties = {};
				for (const [name, propertyValue] of Object.entries(spec.properties)) {
					if (!created.spec[name])
						return { edited: false, reason: `No ${name} on ${spec.type}` };
					created.p[name] = propertyValue;
					held.properties[name] = created.p[name];
				}
			}
			added.push(held);
		}
		return { edited: true, way, value: added };
	}
	if (way === "question-type") {
		const mug = core.form.getMugByPath(path);
		if (!mug) return { edited: false, reason: `no question at ${path}` };
		vellum.setCurrentMug(mug);
		const $change = vellum
			.getQuestionTypeChanger(mug)
			.find(".change-question")
			.filter((_, option) => $(option).data("qtype") === value);
		if ($change.length !== 1)
			return { edited: false, reason: `Vellum does not offer ${value} here` };
		$change.trigger("click");
		return {
			edited: true,
			way,
			value: core.form.getMugByPath(path).__className,
		};
	}
	if (way === "itemset-query" || way === "itemset-property") {
		const select = core.form.getMugByPath(path);
		if (!select) return { edited: false, reason: `no select at ${path}` };
		const itemsets = core.form
			.getChildren(select)
			.filter((child) => child.options.tagName === "itemset");
		if (itemsets.length !== 1)
			return { edited: false, reason: `no single itemset at ${path}` };
		const [itemset] = itemsets;
		vellum.setCurrentMug(itemset);
		if (way === "itemset-property") {
			if (!["sortRef", "labelRef", "valueRef"].includes(property))
				return { edited: false, reason: "unknown itemset property" };
			itemset.p[property] = value;
			return { edited: true, way, value: itemset.p[property] };
		}
		const $designer = $("#formdesigner");
		$designer.find(".collapse-toggle.collapsed").trigger("click");
		const $button = $designer
			.find("[name=property-itemsetData]")
			.closest(".form-group")
			.find(".fd-edit-button");
		if ($button.length !== 1 || $button.prop("disabled"))
			return {
				edited: false,
				reason: "the advanced data source is unavailable",
			};
		$button.trigger("click");
		const $editor = $designer.find(".fd-data-source-editor-container");
		const $query = $editor.find("[name=query]");
		if ($query.length !== 1)
			return { edited: false, reason: "the advanced query field did not open" };
		$query.val(value).trigger("change");
		$editor.find(".fd-data-source-save-button").trigger("click");
		const { nodeset } = itemset.p.itemsetData;
		const filter = itemset.p.filter;
		return {
			edited: true,
			way,
			value: filter ? `${nodeset}[${filter}]` : nodeset,
		};
	}
	if (way !== "builder-model")
		return { edited: false, reason: `no way to edit named ${way}` };
	const mug = core.form.getMugByPath(path);
	if (!mug) return { edited: false, reason: `no question at ${path}` };
	if (property !== undefined) {
		if (!mug.spec[property])
			return {
				edited: false,
				reason: `the question has no property ${property}`,
			};
		mug.p[property] = value;
		return { edited: true, way, value: mug.p[property] };
	}
	const item = mug.p.labelItext;
	if (!item) return { edited: false, reason: "the question has no label text" };
	item.set(label, "default");
	return { edited: true, way, value: item.get("default") };
};
