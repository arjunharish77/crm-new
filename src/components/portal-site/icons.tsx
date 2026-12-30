"use client";

import { createElement } from "react";
import {
  GraduationCap, BookOpen, Library, School, University, Pencil, NotebookPen, Presentation, Award, Trophy, Medal, BadgeCheck, Check, CircleCheck, X, CircleX, Info, CircleHelp, TriangleAlert,
  ShieldCheck, Lock, KeyRound, Fingerprint, Eye, FileText, FileCheck, FilePlus, Files, Folder, FolderUp, Upload, Download, ClipboardList, ClipboardCheck, ListChecks, Paperclip, User, Users,
  UserPlus, CircleUser, Handshake, Heart, HeartHandshake, Smile, Accessibility, Baby, Stethoscope, Activity, Calendar, CalendarCheck, CalendarDays, Clock, Timer, Hourglass, AlarmClock, Bell,
  MapPin, Map as MapIcon, Navigation, Globe, Languages, Plane, Car, Bus, TrainFront, Home, Building, Building2, Landmark, Store, Hotel, Factory, Phone, Mail, MessageCircle, MessagesSquare,
  Send, Headphones, Video, Mic, Camera, Image as ImageIcon, Play, Music, Monitor, Laptop, Smartphone, Wifi, Printer, Wallet, CreditCard, IndianRupee, DollarSign, Euro, Banknote, Receipt,
  Percent, Tag, Gift, ShoppingCart, Package, Truck, Star, Sparkles, Lightbulb, Rocket, Target, Flag, Zap, Flame, Sun, Moon, Cloud, Leaf, TreePine, Sprout, Droplet, Mountain, PawPrint, Search,
  Settings, Wrench, Hammer, Scale, Gavel, Briefcase, ChartBar, ChartLine, TrendingUp, Cpu, Code, Database, FlaskConical, Microscope, Atom, Calculator, Palette, Dumbbell, Utensils, Coffee,
  Bed, ArrowRight, ArrowLeft, ArrowUpRight, ArrowDown, ChevronRight, ChevronDown, Plus, Minus, Link as LinkIcon, ExternalLink, Share2, Quote, LogIn, RefreshCw, Circle, Square,
  type LucideIcon,
} from "lucide-react";
import type { PortalIconName } from "./icon-names";

const ICONS: Record<PortalIconName, LucideIcon> = {
  "graduation-cap": GraduationCap, "book-open": BookOpen, library: Library, school: School, university: University, pencil: Pencil, "notebook-pen": NotebookPen, presentation: Presentation,
  award: Award, trophy: Trophy, medal: Medal, "badge-check": BadgeCheck, check: Check, "circle-check": CircleCheck, x: X, "circle-x": CircleX, info: Info, "circle-help": CircleHelp,
  "triangle-alert": TriangleAlert, "shield-check": ShieldCheck, lock: Lock, "key-round": KeyRound, fingerprint: Fingerprint, eye: Eye, "file-text": FileText, "file-check": FileCheck,
  "file-plus": FilePlus, files: Files, folder: Folder, "folder-up": FolderUp, upload: Upload, download: Download, "clipboard-list": ClipboardList, "clipboard-check": ClipboardCheck,
  "list-checks": ListChecks, paperclip: Paperclip, user: User, users: Users, "user-plus": UserPlus, "circle-user": CircleUser, handshake: Handshake, heart: Heart,
  "heart-handshake": HeartHandshake, smile: Smile, accessibility: Accessibility, baby: Baby, stethoscope: Stethoscope, activity: Activity, calendar: Calendar, "calendar-check": CalendarCheck,
  "calendar-days": CalendarDays, clock: Clock, timer: Timer, hourglass: Hourglass, "alarm-clock": AlarmClock, bell: Bell, "map-pin": MapPin, map: MapIcon, navigation: Navigation,
  globe: Globe, languages: Languages, plane: Plane, car: Car, bus: Bus, "train-front": TrainFront, home: Home, building: Building, "building-2": Building2, landmark: Landmark, store: Store,
  hotel: Hotel, factory: Factory, phone: Phone, mail: Mail, "message-circle": MessageCircle, "messages-square": MessagesSquare, send: Send, headphones: Headphones, video: Video, mic: Mic,
  camera: Camera, image: ImageIcon, play: Play, music: Music, monitor: Monitor, laptop: Laptop, smartphone: Smartphone, wifi: Wifi, printer: Printer, wallet: Wallet,
  "credit-card": CreditCard, "indian-rupee": IndianRupee, "dollar-sign": DollarSign, euro: Euro, banknote: Banknote, receipt: Receipt, percent: Percent, tag: Tag, gift: Gift,
  "shopping-cart": ShoppingCart, package: Package, truck: Truck, star: Star, sparkles: Sparkles, lightbulb: Lightbulb, rocket: Rocket, target: Target, flag: Flag, zap: Zap, flame: Flame,
  sun: Sun, moon: Moon, cloud: Cloud, leaf: Leaf, "tree-pine": TreePine, sprout: Sprout, droplet: Droplet, mountain: Mountain, "paw-print": PawPrint, search: Search, settings: Settings,
  wrench: Wrench, hammer: Hammer, scale: Scale, gavel: Gavel, briefcase: Briefcase, "chart-bar": ChartBar, "chart-line": ChartLine, "trending-up": TrendingUp, cpu: Cpu, code: Code,
  database: Database, "flask-conical": FlaskConical, microscope: Microscope, atom: Atom, calculator: Calculator, palette: Palette, dumbbell: Dumbbell, utensils: Utensils, coffee: Coffee,
  bed: Bed, "arrow-right": ArrowRight, "arrow-left": ArrowLeft, "arrow-up-right": ArrowUpRight, "arrow-down": ArrowDown, "chevron-right": ChevronRight, "chevron-down": ChevronDown,
  plus: Plus, minus: Minus, link: LinkIcon, "external-link": ExternalLink, "share-2": Share2, quote: Quote, "log-in": LogIn, "refresh-cw": RefreshCw, circle: Circle, square: Square,
};

/** An icon of a portal page by its name; a name that is not in the list shows a plain circle. */
export function PortalIcon({ name, size = 20, label }: { name: string; size?: number | string; label?: string }) {
  const known = Object.prototype.hasOwnProperty.call(ICONS, name) ? ICONS[name as PortalIconName] : Circle;
  return createElement(known, { size, strokeWidth: 1.9, ...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true }) });
}
