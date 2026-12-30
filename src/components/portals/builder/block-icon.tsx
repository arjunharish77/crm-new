import { createElement } from "react";
import { AppWindow, Badge, BadgeCheck, BookOpen, CalendarClock, CircleUser, ClipboardList, ClipboardPen, Code, Columns2, Component, FilePlus, Files, FolderUp, GalleryHorizontal, GalleryHorizontalEnd, Hash, Heading, Image as ImageIcon, Images, IndianRupee, Languages, LayoutGrid, Library, ListChecks, ListCollapse, ListTodo, LogIn, MapPin, Menu, MessagesSquare, Milestone, Minus, MousePointerClick, MoveVertical, PanelTop, Play, Quote, RectangleHorizontal, Share2, Square, Star, Table, Text, Timer, User, Wallet, type LucideIcon } from "lucide-react";

// The icon of each kind of block (`icon` in lib/portals/blocks.ts). Apart from PortalIcon, whose list goes to visitors.
export const BLOCK_ICONS: Record<string, LucideIcon> = {
    "app-window": AppWindow, badge: Badge, "badge-check": BadgeCheck, "book-open": BookOpen, "calendar-clock": CalendarClock, "circle-user": CircleUser, "clipboard-list": ClipboardList, "clipboard-pen": ClipboardPen, code: Code, "columns-2": Columns2, component: Component,
    "file-plus": FilePlus, files: Files, "folder-up": FolderUp, "gallery-horizontal": GalleryHorizontal, "gallery-horizontal-end": GalleryHorizontalEnd, hash: Hash, heading: Heading, image: ImageIcon, images: Images, "indian-rupee": IndianRupee,
    languages: Languages, "layout-grid": LayoutGrid, library: Library, "list-checks": ListChecks, "list-collapse": ListCollapse, "list-todo": ListTodo, "log-in": LogIn, "map-pin": MapPin, menu: Menu, "messages-square": MessagesSquare, milestone: Milestone, minus: Minus,
    "mouse-pointer-click": MousePointerClick, "move-vertical": MoveVertical, "panel-top": PanelTop, play: Play, quote: Quote, "rectangle-horizontal": RectangleHorizontal, "share-2": Share2, square: Square, star: Star, table: Table, text: Text, timer: Timer, user: User, wallet: Wallet,
};
export const BlockIcon = ({ name, size = 16 }: { name: string | undefined; size?: number }) => createElement((name && BLOCK_ICONS[name]) || Square, { size, "aria-hidden": true });
