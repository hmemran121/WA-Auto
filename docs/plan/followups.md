# Small follow-ups (open)

When one is done, replace its row with `✅ Sx — <commit>`.

| # | Item | Proposal |
|---|---|---|
| S1 | Pre-B-2 fish orders carry the ice-box fee in `total_amount`, `packaging_charge` 0; editing at `/manifest` drops it | one-off data migration into `packaging_charge` (dry-run report first; money: own test) |
| S2 | `/api/v1/fish/calculate*` previews add the client's `previousDue` | read the due from the ledger on the server |
| S3 | `tenant_plugins.tenant_id` VARCHAR vs `tenants.id` UUID | migration to UUID (Phase D prep) |
| S4 | Type-check baseline 53 | fix missing types (`OrderStatus` lacks `'merged'`, …), lower the ratchet stepwise |
| S5 | `real_data_campaign.test.js` quarantined | `scripts/db/clone-prod-to-test.js` (anonymised), then un-quarantine |
| S6 | `ContactsView` chunk 506 kB | lazy-load its sub-panels |
| S7 | `patches/whatsapp-web.js+1.34.8.patch` (upstream #201990) | drop when an upstream release contains it |
| S8 | Coverage floors | raise after each B-4/B-5 phase |
| S9 | Audience analytics (`getAudiencePerformanceAnalytics`) adds COUNT/SUM strings: '0'+'2' = '02', two rows of a tag = '021' | `Number()` the counts (behaviour change: own commit; test pins today's output) |
| S10 | `socket/handlers/incoming.js` calls `db.getCustomerByPhone`, which does not exist (error swallowed), so a stored real name is never preferred over the WhatsApp notifyName | call `db.getCustomerByNumber(cleanFrom)` (behaviour change: own commit + test) |
| S11 | `IntelligenceHubView.tsx` calls `GET /api/contacts`: no such route and no permission rule, so the access gate denies it (403 in the log) | point it at the real list route (`/api/customers`?) or add route + rule |
| ✅ S12 — `1e310d5` | Settings › Campaign Blocklist panel | |
| S13 | Campaigns page (and so the campaign report) is hidden while WhatsApp is disconnected | show the tracker/report even when offline; only block sending |
| S14 | Instant campaigns are named automatically; `run-instant` ignores a `name` (campaign-service already accepts `data.name`) | name field in TemplateCampaign + pass `name` in the route |

Accepted, no work: Playwright DNS-rebinding window (superadmin/manager-only scraper); nginx static-asset
headers are Phase C-2.
