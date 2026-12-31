import { PageHeader } from "@/components/layout/page-header";
import { RoleGuard } from "@/components/auth/role-guard";
import { ErrorState } from "@/components/common/error-state";
import { FromAnAgency } from "@/components/capture/from-an-agency";
import { ImportWizard } from "@/components/imports/import-wizard";
import { MODULE_NOUN, parseWizardModule } from "@/components/imports/import-mapping";

// Piece 4: the CSV import wizard (?module=LEAD|OPPORTUNITY), opened from the Leads and
// Opportunities lists and from Settings › Integrations › Imports. Admins only, like the import API
// (requireTenantAdmin): anyone else is told so.
export default async function NewImportPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const importModule = parseWizardModule(typeof params.module === "string" ? params.module : undefined);
  const noun = MODULE_NOUN[importModule];
  return (
    <RoleGuard requiredRole="Tenant Admin" denied={<ErrorState kind="permission" title="You don't have access to imports" description="Only workspace admins can import records. Ask an admin to import the file for you." />}>
      <div className="min-w-0 max-w-[1080px]">
        <PageHeader
          title={`Import ${noun.many}`}
          description={`Add or update ${noun.many} from a CSV file in five steps. No records change until the last step.`}
          backHref={noun.listHref}
          backLabel={noun.listLabel}
          secondaryActions={importModule === "LEAD" ? <FromAnAgency /> : undefined}
        />
        <ImportWizard key={importModule} module={importModule} />
      </div>
    </RoleGuard>
  );
}
