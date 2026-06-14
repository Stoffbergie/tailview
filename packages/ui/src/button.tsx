import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "./lib/utils";

const buttonVariants = cva("tv-button", {
	variants: {
		variant: {
			default: "tv-button-default",
			secondary: "tv-button-secondary",
			ghost: "tv-button-ghost",
			danger: "tv-button-danger",
		},
		size: {
			default: "tv-button-size-default",
			sm: "tv-button-size-sm",
			icon: "tv-button-size-icon",
		},
	},
	defaultVariants: {
		variant: "default",
		size: "default",
	},
});

export type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> &
	VariantProps<typeof buttonVariants>;

export function Button({ className, variant, size, ...props }: ButtonProps) {
	return (
		<button
			className={cn(buttonVariants({ variant, size }), className)}
			{...props}
		/>
	);
}
