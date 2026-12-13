-- Additive ownership protection. The existing global provider FK is retained. This key also
-- checks tenant and channel for new/changed references without rewriting legacy senders.
-- Legacy references must be audited before a separate VALIDATE CONSTRAINT operation; do not
-- silently repair/replace another tenant's provider or mark a domain verified.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create unique index if not exists "CommunicationProviderConfig_tenant_id_channel_key"
  on "CommunicationProviderConfig" ("tenantId", id, channel);

alter table "SenderIdentity"
  add constraint "SenderIdentity_tenant_provider_channel_fkey"
  foreign key ("tenantId", "providerConfigId", channel)
  references "CommunicationProviderConfig" ("tenantId", id, channel)
  not valid;
