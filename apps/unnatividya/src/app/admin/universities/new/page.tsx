import { getAdminSession } from "@/lib/admin-auth";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { CatalogCreateForm } from "@/components/catalog-create-form";

export const metadata: Metadata = {
  title: "New University",
  robots: { index: false, follow: false, nocache: true },
};

export default async function NewUniversityPage() {
  if (!await getAdminSession()) redirect("/admin/login");
  return (
    <section className="admin-shell">
      <div className="container">
        <div className="admin-page-head">
          <div>
            <span className="eyebrow">CMS</span>
            <h1>New university</h1>
            <p>Start a new university. It stays unpublished until you publish it from its page.</p>
          </div>
          <Link className="btn ghost" href="/admin/universities">Back to universities</Link>
        </div>
        <section className="card admin-detail-card">
          <CatalogCreateForm entityType="university" />
        </section>
      </div>
    </section>
  );
}
