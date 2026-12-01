import { redirect } from "next/navigation";

// Merged into the one-person CMS (facts plan Wave 2, Q10); old links and bookmarks land here.
export default function Moved() {
  redirect("/admin/facts#weekly");
}
