// The icons a portal page can show: a chosen list, so a public page loads these drawings and not the whole library.
// Names as in lucide. The builder's icon picker and the kit for AI apps offer exactly these.
export const PORTAL_ICON_NAMES = [
  "graduation-cap", "book-open", "library", "school", "university", "pencil", "notebook-pen", "presentation", "award", "trophy", "medal", "badge-check",
  "check", "circle-check", "x", "circle-x", "info", "circle-help", "triangle-alert", "shield-check", "lock", "key-round", "fingerprint", "eye",
  "file-text", "file-check", "file-plus", "files", "folder", "folder-up", "upload", "download", "clipboard-list", "clipboard-check", "list-checks", "paperclip",
  "user", "users", "user-plus", "circle-user", "handshake", "heart", "heart-handshake", "smile", "accessibility", "baby", "stethoscope", "activity",
  "calendar", "calendar-check", "calendar-days", "clock", "timer", "hourglass", "alarm-clock", "bell", "map-pin", "map", "navigation", "globe", "languages", "plane", "car", "bus", "train-front", "home", "building", "building-2", "landmark", "store", "hotel", "factory",
  "phone", "mail", "message-circle", "messages-square", "send", "headphones", "video", "mic", "camera", "image", "play", "music", "monitor", "laptop", "smartphone", "wifi", "printer",
  "wallet", "credit-card", "indian-rupee", "dollar-sign", "euro", "banknote", "receipt", "percent", "tag", "gift", "shopping-cart", "package", "truck",
  "star", "sparkles", "lightbulb", "rocket", "target", "flag", "zap", "flame", "sun", "moon", "cloud", "leaf", "tree-pine", "sprout", "droplet", "mountain", "paw-print",
  "search", "settings", "wrench", "hammer", "scale", "gavel", "briefcase", "chart-bar", "chart-line", "trending-up", "cpu", "code", "database", "flask-conical", "microscope", "atom", "calculator", "palette", "dumbbell", "utensils", "coffee", "bed",
  "arrow-right", "arrow-left", "arrow-up-right", "arrow-down", "chevron-right", "chevron-down", "plus", "minus", "link", "external-link", "share-2", "quote", "log-in", "refresh-cw", "circle", "square",
] as const;
export type PortalIconName = (typeof PORTAL_ICON_NAMES)[number];
