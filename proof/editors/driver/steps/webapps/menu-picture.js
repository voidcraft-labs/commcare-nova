// Decode the actual CSS image Web Apps gave the menu command. A background
// URL alone looks the same in the DOM when the file can't be loaded.
async ({ label }) => {
	const rows = document.querySelectorAll(
		"#menu-region .menus-container > .formplayer-request",
	);
	const row = [...rows].find(
		(command) =>
			command.querySelector(".module-column-name")?.textContent.trim() ===
			label,
	);
	const picture = row?.querySelector(
		".module-icon-image, .gridicon:not(.gridicon-circle)",
	);
	const url = /^url\(["']?(.*?)["']?\)$/.exec(
		picture?.style.backgroundImage ?? "",
	)?.[1];
	if (!url) throw new Error(`No picture on the menu command "${label}"`);
	const image = new Image();
	image.src = url;
	await image.decode();
	return { width: image.naturalWidth, height: image.naturalHeight };
};
