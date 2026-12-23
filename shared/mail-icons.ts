/** A brand's envelope icons, drawn into public/ by scripts/generate-mail-icons.mjs. */
export const mailIcons = (brand: string) => ({
	tab: { svg: `/${brand}-mail-icon.svg`, png: `/${brand}-mail-icon-32.png` },
	unreadTab: { svg: `/${brand}-mail-icon-unread.svg`, png: `/${brand}-mail-icon-unread-32.png` },
	app180: `/${brand}-mail-icon-180.png`,
	app192: `/${brand}-mail-icon-192.png`,
	app512: `/${brand}-mail-icon-512.png`,
	badge: `/${brand}-mail-badge-96.png`,
});
