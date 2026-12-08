// House lint (climb gate G14). The mail portal wears one house: the Kumo
// components and tokens. A local override is a new fault, so the overrides a
// typecheck and a grader both pass are refused here. Ported from the Whispyr
// Reports v14 rule set (stylesheet, native title, button height, descendant
// selector, second font), plus native select, confirm and datetime-local,
// hard-coded palette colours and arbitrary px type.
import tseslint from "typescript-eslint";

const PALETTE = "(text|bg|border|ring|fill|stroke|from|to|via|outline|decoration|divide|placeholder|accent|caret|shadow)-(slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|black|white)\\b";
const HEX = "#[0-9a-fA-F]{3,8}\\b";
const stringMatching = (pattern) => `:matches(Literal[value=/${pattern}/], TemplateElement[value.raw=/${pattern}/])`;

const appRules = [
	{ selector: "ImportDeclaration[source.value=/\\.css$/][source.value!='./index.css']", message: "No feature stylesheet: it restyles the house from outside. Use the house components and tokens." },
	{ selector: "JSXOpeningElement[name.name='select']", message: "No native <select>: use the house Select." },
	{ selector: "CallExpression[callee.name='confirm'], CallExpression[callee.property.name='confirm'][callee.object.name='window']", message: "No window.confirm: use the house dialog." },
	{ selector: "Literal[value='datetime-local']", message: "No native datetime-local: use the house date and time picker." },
	{ selector: "JSXOpeningElement[name.name=/^[a-z]/] > JSXAttribute[name.name='title']", message: "A hint is the house Tooltip, never the browser's own title tooltip." },
	{ selector: stringMatching(`(^|\\s|:)${PALETTE}`), message: "No hard-coded palette colour: use a house token (kumo-*)." },
	{ selector: stringMatching(`\\[${HEX}\\]|^${HEX}$`), message: "No hard-coded hex colour: use a house token." },
	{ selector: stringMatching("(^|\\s|:)text-\\[\\d+(\\.\\d+)?px\\]"), message: "No arbitrary px type size: use the house type scale." },
	{ selector: `${stringMatching("(^|\\s|:)font-(\\[|mono|serif)")}, Property[key.name='fontFamily']`, message: "No second font: the house has one family." },
	{ selector: stringMatching("\\[&_(button|input|a|p|select|textarea)[\\].]"), message: "Do not reach into a house control with a descendant selector." },
	{ selector: `JSXOpeningElement[name.name=/^(Button|Input|Select|Combobox|Switch|Checkbox|Tabs|DropdownMenu)$/] > JSXAttribute[name.name='className'] ${stringMatching("(^|\\s)(min-)?h-(\\[|\\d)")}`, message: "A house control keeps the house height: choose a size, do not set a height." },
];

// Worker-rendered pages (sign-in, admin, bulk) are HTML in template strings, so the same laws read the markup and CSS text.
const workerPageRules = [
	{ selector: stringMatching(HEX), message: "Worker page: hard-coded colour; use the house tokens." },
	{ selector: stringMatching("<select\\b"), message: "Worker page: native <select>." },
	{ selector: stringMatching("\\bconfirm\\("), message: "Worker page: window.confirm." },
	{ selector: stringMatching("datetime-local"), message: "Worker page: native datetime-local." },
	{ selector: stringMatching("\\stitle=\""), message: "Worker page: native title tooltip." },
	{ selector: stringMatching("font-family:\\s*(?!inherit|var\\()"), message: "Worker page: a font family other than the house one." },
];

export default [
	{ ignores: ["build/**", "node_modules/**", ".react-router/**", "**/*.test.ts", "**/*.test.tsx"] },
	// A house law is not switched off line by line.
	{ linterOptions: { noInlineConfig: true, reportUnusedInlineConfigs: "off" } },
	{
		files: ["app/**/*.ts", "app/**/*.tsx"],
		languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
		rules: { "no-restricted-syntax": ["error", ...appRules] },
	},
	{
		files: ["workers/routes/{admin,admin-ai-cost-page,admin-mailboxes-page,auth-pages,brand,bulk,credential-recovery}.ts"],
		languageOptions: { parser: tseslint.parser },
		rules: { "no-restricted-syntax": ["error", ...workerPageRules] },
	},
];
