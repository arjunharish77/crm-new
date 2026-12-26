"use client";

import { useState } from "react";
import { apiFetch } from "@/lib/api";
import { FormField } from "@/components/common/form-field";
import { Section } from "@/components/common/section";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectItem } from "@/components/ui/select";
import { TableCell, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { formatCount } from "@/lib/display/format";
import { humanizeEnum } from "@/lib/display/status";
import { Plus } from "lucide-react";
import { DeskDialog, DeskTable, RowActions, useDeskAction, useDeskDelete, useDeskList } from "./desk-shared";

const NO_CATEGORY = "__none__";

type KbCategory = { id: string; name: string; description: string | null; isActive: boolean };
type KbArticle = { id: string; title: string; body: string; categoryId: string | null; version: number; visibility: string; isActive: boolean; helpfulCount?: number; unhelpfulCount?: number };

// Knowledge base: the articles beside their categories on a wide screen, each list with its own Add
// button and window. An article is never overwritten: saving an edit adds a new version (same title).
// Deleting a category leaves its articles in place without one.
export function KnowledgeBaseTab() {
    const articles = useDeskList<KbArticle>("/knowledge-base/articles", "The articles couldn't be loaded.");
    const categories = useDeskList<KbCategory>("/knowledge-base/categories", "The categories couldn't be loaded.");
    const [article, setArticle] = useState<KbArticle | "new" | null>(null);
    const [category, setCategory] = useState<KbCategory | "new" | null>(null);
    const { busy, run } = useDeskAction(articles.load);
    const reloadBoth = () => Promise.all([articles.load(), categories.load()]);
    const removeCategory = useDeskDelete("/knowledge-base/categories", "category", reloadBoth);

    const categoryName = (id: string | null) => (id ? categories.rows.find((item) => item.id === id)?.name ?? "Unknown category" : "—");
    const versionsIn = (id: string) => articles.rows.filter((item) => item.categoryId === id).length;
    const toggleActive = (item: KbArticle) => run(
        () => apiFetch(`/knowledge-base/articles/${item.id}/active`, { method: "PATCH", body: JSON.stringify({ isActive: !item.isActive }) }),
        item.isActive ? "Article turned off" : "Article turned on",
        "The article couldn't be updated",
    );
    const addArticle = () => setArticle("new");
    const addCategory = () => setCategory("new");

    return (
        <div className="grid min-w-0 grid-cols-1 gap-x-6 gap-y-2 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <Section title="Articles" description="Case pages suggest the newest version that is on." className="border-b-0 py-0" actions={<Button size="sm" onClick={addArticle}><Plus className="size-4" />Add article</Button>}>
                <DeskTable list={articles} columns={["Article", "Category", "Version", "Helpful", "Status"]} empty="No articles yet" addLabel="Add article" onAdd={addArticle} exportName="Knowledge base articles">
                    {articles.rows.map((item) => (
                        <TableRow key={item.id}>
                            <TableCell className="max-w-0 w-full truncate font-medium" title={item.title}>{item.title}</TableCell>
                            <TableCell>{categoryName(item.categoryId)}</TableCell>
                            <TableCell>v{item.version} · {humanizeEnum(item.visibility)}</TableCell>
                            <TableCell>{item.helpfulCount || item.unhelpfulCount ? `${item.helpfulCount ?? 0} yes, ${item.unhelpfulCount ?? 0} no` : "No votes yet"}</TableCell>
                            <TableCell><Badge tone={item.isActive ? "success" : "neutral"}>{item.isActive ? "On" : "Off"}</Badge></TableCell>
                            <TableCell>
                                <RowActions name={item.title} onEdit={() => setArticle(item)}>
                                    <Button variant="outline" size="sm" disabled={busy} onClick={() => toggleActive(item)} aria-label={`${item.isActive ? "Turn off" : "Turn on"} ${item.title}, version ${item.version}`}>{item.isActive ? "Turn off" : "Turn on"}</Button>
                                </RowActions>
                            </TableCell>
                        </TableRow>
                    ))}
                </DeskTable>
            </Section>
            <Section title="Categories" description="Group articles so they are easy to find." className="border-b-0 py-0" actions={<Button size="sm" variant="outline" onClick={addCategory}><Plus className="size-4" />Add category</Button>}>
                <DeskTable list={categories} columns={["Category", "Article versions"]} empty="No categories yet" addLabel="Add category" onAdd={addCategory} exportName="Knowledge base categories">
                    {categories.rows.map((item) => (
                        <TableRow key={item.id}>
                            <TableCell className="w-full font-medium">{item.name}</TableCell>
                            <TableCell>{formatCount(versionsIn(item.id))}</TableCell>
                            <TableCell>
                                <RowActions name={item.name} onEdit={() => setCategory(item)} onDelete={() => {
                                    const count = versionsIn(item.id);
                                    return removeCategory(item, `the ${item.name} category`, count ? `Its ${count} article version${count === 1 ? "" : "s"} stay in the knowledge base without a category.` : undefined);
                                }} />
                            </TableCell>
                        </TableRow>
                    ))}
                </DeskTable>
            </Section>
            {article ? <ArticleDialog article={article === "new" ? null : article} categories={categories.rows} onClose={() => setArticle(null)} onSaved={articles.load} /> : null}
            {category ? <CategoryDialog category={category === "new" ? null : category} categories={categories.rows} onClose={() => setCategory(null)} onSaved={reloadBoth} /> : null}
        </div>
    );
}

/** What saving an article sends: a new article, or the next version of `editing` with its visibility kept. */
export function articleVersionBody(form: { title: string; body: string; categoryId: string | null }, editing: { visibility?: string | null } | null) {
    return { title: form.title.trim(), body: form.body, categoryId: form.categoryId, ...(editing?.visibility ? { visibility: editing.visibility } : {}) };
}

function ArticleDialog({ article, categories, onClose, onSaved }: { article: KbArticle | null; categories: KbCategory[]; onClose: () => void; onSaved: () => unknown }) {
    const [title, setTitle] = useState(article?.title ?? "");
    const [body, setBody] = useState(article?.body ?? "");
    const [categoryId, setCategoryId] = useState(article?.categoryId ?? NO_CATEGORY);
    const [errors, setErrors] = useState<{ title?: string; body?: string }>({});
    const { busy, run } = useDeskAction(onSaved);
    const save = async () => {
        const problems = { title: title.trim() ? undefined : "Enter a title.", body: body.trim() ? undefined : "Write the article." };
        setErrors(problems);
        if (problems.title || problems.body) return;
        // The same request for a new article and for an edit: the same title saves the next version.
        // An edit keeps the article's visibility (the server makes a version Internal when none is sent).
        const ok = await run(
            () => apiFetch("/knowledge-base/articles", { method: "POST", body: JSON.stringify(articleVersionBody({ title, body, categoryId: categoryId === NO_CATEGORY ? null : categoryId }, article)) }),
            article ? `Version ${article.version + 1} saved` : "Article added",
            "The article couldn't be saved",
        );
        if (ok) onClose();
    };
    return (
        <DeskDialog title={article ? "Edit article" : "Add article"} subtitle={article ? "Saving adds a new version. The old one is kept." : undefined} maxWidth="sm" saving={busy} dirty={title !== (article?.title ?? "") || body !== (article?.body ?? "") || categoryId !== (article?.categoryId ?? NO_CATEGORY)} saveLabel={article ? "Save new version" : "Save"} onClose={onClose} onSave={save}>
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_200px]">
                <FormField id="kb-article-title" label="Title" required error={errors.title} help={article ? "The title names the article, so it can't change here." : undefined}>
                    <Input autoFocus={!article} disabled={!!article} value={title} onChange={(event) => { setTitle(event.target.value); setErrors((current) => ({ ...current, title: undefined })); }} />
                </FormField>
                <SelectField id="kb-article-category" label="Category" value={categoryId} onValueChange={setCategoryId}>
                    <SelectItem value={NO_CATEGORY}>No category</SelectItem>
                    {categories.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}
                    {categoryId !== NO_CATEGORY && !categories.some((item) => item.id === categoryId) ? <SelectItem value={categoryId}>Unknown category</SelectItem> : null}
                </SelectField>
            </div>
            <FormField id="kb-article-body" label="Article" required error={errors.body}>
                <Textarea rows={10} className="max-h-[50dvh]" value={body} onChange={(event) => { setBody(event.target.value); setErrors((current) => ({ ...current, body: undefined })); }} />
            </FormField>
        </DeskDialog>
    );
}

function CategoryDialog({ category, categories, onClose, onSaved }: { category: KbCategory | null; categories: KbCategory[]; onClose: () => void; onSaved: () => unknown }) {
    const [name, setName] = useState(category?.name ?? "");
    const [error, setError] = useState<string | null>(null);
    const { busy, run } = useDeskAction(onSaved);
    const save = async () => {
        const trimmed = name.trim();
        if (!trimmed) return setError("Enter a category name.");
        if (categories.some((item) => item.id !== category?.id && item.name.trim().toLowerCase() === trimmed.toLowerCase())) return setError(`There's already a category called ${trimmed}.`);
        if (category && trimmed === category.name) return onClose();
        const body = JSON.stringify({ name: trimmed });
        const ok = await run(
            () => (category ? apiFetch(`/knowledge-base/categories/${category.id}`, { method: "PATCH", body }) : apiFetch("/knowledge-base/categories", { method: "POST", body })),
            category ? "Category renamed" : "Category added",
            category ? "The category couldn't be renamed" : "The category couldn't be created",
        );
        if (ok) onClose();
    };
    return (
        <DeskDialog title={category ? `Rename ${category.name}` : "Add category"} saving={busy} dirty={name !== (category?.name ?? "")} saveLabel={category ? "Rename" : "Save"} onClose={onClose} onSave={save}>
            <FormField id="kb-category-name" label="Category name" required error={error}>
                <Input autoFocus value={name} onChange={(event) => { setName(event.target.value); setError(null); }} />
            </FormField>
        </DeskDialog>
    );
}
