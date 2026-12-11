export function arabicText(text: string) {
	const letters = text.match(/\p{L}/gu) ?? [];
	return letters.filter((letter) => /\p{Script=Arabic}/u.test(letter)).length * 2 > letters.length;
}
