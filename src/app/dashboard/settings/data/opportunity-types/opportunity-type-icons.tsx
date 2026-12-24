'use client';

import {
    Award, BookOpen, Briefcase, Building2, Calendar, CheckCircle, Clock, Compass, CreditCard, Database, DollarSign, FileText,
    Flag, Folder, Globe, GraduationCap, Grid, Headphones, Home, Inbox, Layers, Layout, Lightbulb, Mail, MapPin, MessageCircle,
    Phone, Rocket, School, Sparkles, Star, Target, TrendingUp, Trophy, Users, Zap,
    type LucideIcon, type LucideProps,
} from 'lucide-react';
import { NamedIcon } from '@/components/common/named-icon';

// The icons an opportunity type can be given. They are imported by name so this page doesn't download
// the whole icon library (about 675 KB); a name saved earlier that isn't in the list still shows,
// through NamedIcon, which fetches the full set once and shows the fallback meanwhile.
export const OPPORTUNITY_ICONS: Record<string, LucideIcon> = {
    GraduationCap, Building2, Briefcase, Users, Target, Trophy,
    DollarSign, Star, Zap, Rocket, TrendingUp, Award,
    BookOpen, Calendar, CheckCircle, Clock, Compass, CreditCard,
    Database, FileText, Flag, Folder, Globe, Grid,
    Headphones, Home, Inbox, Layers, Layout, Lightbulb,
    Mail, MapPin, MessageCircle, Phone, School, Sparkles,
};

export const COMMON_ICONS = Object.keys(OPPORTUNITY_ICONS);

export function OpportunityTypeIcon({ name, fallback = Layout, ...props }: { name?: string | null; fallback?: LucideIcon } & Omit<LucideProps, 'name'>) {
    const Known = name ? OPPORTUNITY_ICONS[name] : undefined;
    if (Known) return <Known {...props} />;
    return <NamedIcon name={name} fallback={fallback} {...props} />;
}
