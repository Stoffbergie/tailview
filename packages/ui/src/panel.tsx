import type * as React from "react";
import { cn } from "./lib/utils";

export function Panel({
	className,
	...props
}: React.HTMLAttributes<HTMLElement>) {
	return <section className={cn("tv-panel", className)} {...props} />;
}
