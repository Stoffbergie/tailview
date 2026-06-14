import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "./lib/utils";

const buttonVariants = cva(
	"inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md border text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
	{
		variants: {
			variant: {
				default:
					"border-primary bg-primary text-primary-foreground hover:bg-primary/86",
				secondary:
					"border-border bg-secondary text-secondary-foreground hover:bg-secondary/86",
				ghost:
					"border-transparent bg-transparent text-muted-foreground hover:bg-accent hover:text-accent-foreground",
				danger:
					"border-destructive bg-destructive text-destructive-foreground hover:bg-destructive/88",
				toolbar:
					"border-transparent bg-transparent text-muted-foreground shadow-none hover:bg-white/[0.08] hover:text-foreground",
			},
			size: {
				default: "h-9 px-3",
				sm: "h-7 px-2.5 text-xs",
				icon: "size-7",
				tool: "size-8 rounded-md",
				segment: "h-8 w-full rounded-md px-2 text-xs",
			},
		},
		defaultVariants: {
			variant: "default",
			size: "default",
		},
	},
);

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
