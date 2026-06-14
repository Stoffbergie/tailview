import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "./lib/utils";

const badgeVariants = cva(
	"inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium leading-none",
	{
		variants: {
			variant: {
				default: "border-emerald-400/24 bg-emerald-400/12 text-emerald-200",
				warning: "border-amber-300/24 bg-amber-300/12 text-amber-200",
				danger: "border-destructive/32 bg-destructive/16 text-red-100",
				muted: "border-border bg-muted text-muted-foreground",
			},
			size: {
				default: "min-h-6",
				chip: "min-h-5 px-2 py-0.5 text-[11px]",
			},
		},
		defaultVariants: {
			variant: "default",
			size: "default",
		},
	},
);

export type BadgeProps = React.HTMLAttributes<HTMLSpanElement> &
	VariantProps<typeof badgeVariants>;

export function Badge({ className, variant, size, ...props }: BadgeProps) {
	return (
		<span
			className={cn(badgeVariants({ variant, size }), className)}
			{...props}
		/>
	);
}
