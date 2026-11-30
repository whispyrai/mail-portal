// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Link } from "react-router";
import { useBrand } from "~/hooks/useBrand";

/** The brand mark and name, linking home. The SPA twin of `brandLogo` in workers/routes/brand.ts. */
export default function BrandLogo() {
	const { name, mark, markWidth, markHeight, markIsWordmark } = useBrand();
	return (
		<Link
			to="/"
			aria-label={`${name} Mail`}
			className="inline-flex items-center gap-2.5 text-kumo-default no-underline"
		>
			<img
				src={mark}
				alt=""
				width={markWidth}
				height={markHeight}
				className="block h-[var(--mark-height,30px)] w-auto"
			/>
			<span className="text-[19px] font-bold leading-none tracking-[-0.01em]">
				{!markIsWordmark && `${name} `}
				<span className="font-normal text-kumo-subtle">Mail</span>
			</span>
		</Link>
	);
}
