import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "./lib/utils";

const badgeVariants = cva("tv-badge", {
	variants: {
		variant: {
			default: "tv-badge-default",
			warning: "tv-badge-warning",
			danger: "tv-badge-danger",
			muted: "tv-badge-muted",
		},
	},
	defaultVariants: {
		variant: "default",
	},
});

export type BadgeProps = React.HTMLAttributes<HTMLSpanElement> &
	VariantProps<typeof badgeVariants>;

export function Badge({ className, variant, ...props }: BadgeProps) {
	return (
		<span className={cn(badgeVariants({ variant }), className)} {...props} />
	);
}
