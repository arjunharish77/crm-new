'use client';

import * as React from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { cn } from '@/lib/utils';

interface StatCardProps {
    title: string;
    value: string | number;
    icon: React.ReactNode;
    trend?: {
        value: number;
        label: string;
        isPositive: boolean;
    };
    color?: string;
}

export function StatCard({ title, value, icon, trend }: StatCardProps) {
    const toneClassName = trend
        ? trend.isPositive
            ? "bg-primary/8 text-primary border-primary/20"
            : "bg-destructive/8 text-destructive border-destructive/20"
        : "bg-primary/8 text-primary border-primary/20";

    return (
        <Card className="relative h-full overflow-hidden py-2.5">
            <CardContent>
                <div className="mb-0.5 flex items-center justify-between gap-2">
                    <span className="min-w-0 break-words text-sm font-medium text-muted-foreground">
                        {title}
                    </span>
                    <div
                        className={cn(
                            "flex size-6 shrink-0 items-center justify-center rounded-md border [&_svg]:size-3.5",
                            toneClassName
                        )}
                    >
                        {icon}
                    </div>
                </div>

                <div className="text-xl font-semibold leading-7 tracking-tight">
                    {value}
                </div>

                {trend && (
                    <div className="flex items-center gap-1">
                        <span
                            className={cn(
                                "flex items-center text-sm font-semibold",
                                trend.isPositive ? "text-primary" : "text-destructive"
                            )}
                        >
                            {trend.isPositive ? '+' : '-'}{Math.abs(trend.value)}%
                        </span>
                        <span className="text-xs text-muted-foreground">{trend.label}</span>
                    </div>
                )}
            </CardContent>
        </Card>
    );
}
