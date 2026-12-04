import type { Uuid } from "./uuid";

export type CalloutCommand =
	| { readonly kind: "menu"; readonly module: Uuid }
	| { readonly kind: "list"; readonly module: Uuid }
	| { readonly kind: "form"; readonly module: Uuid; readonly form: Uuid }
	| { readonly kind: "search"; readonly module: Uuid };
