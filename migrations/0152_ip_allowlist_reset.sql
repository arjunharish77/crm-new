-- "Enforce IP Restrictions" was saved for years but never enforced, and its lists couldn't be set
-- from any screen. The switch is now enforced on every request, so a stored "on" must not start
-- refusing people the moment this deploys. Switch it off everywhere; any stored lists are kept.
-- Workspace admins turn it on again from Settings > Security & compliance > Sign-in networks,
-- which refuses a policy that would lock out the admin saving it.
update "SecurityPolicy"
set "enforceIpRestrictions" = false, "updatedAt" = now()
where "enforceIpRestrictions" = true;

-- Per-workspace choice: whether the network rule also applies to partner users (agencies that
-- often work from their own offices). On by default, so "only from our network" stays true.
alter table "SecurityPolicy" add column if not exists "ipRestrictionsApplyToPartners" boolean not null default true;
